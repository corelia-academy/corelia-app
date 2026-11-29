// .claude/skills/course-author/test/naming.test.mjs
// Test các ràng buộc tất định về quy tắc đặt tên module và lesson (N-01 đến N-05)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execSync } from "node:child_process";
import {
  lintCurriculumData,
  MAX_MODULE_TITLE_CHARS,
  MAX_LESSON_TITLE_CHARS,
  LABEL_COLON_REGEX,
  loadForbiddenPrefixes,
} from "../scripts/curriculum-lint.mjs";
import { computeLabels, formatPartLetter, buildRelabeler, referencesLesson } from "../scripts/labels-lib.mjs";

const rootDir = path.resolve(".");
const fixtureDir = path.join(rootDir, ".claude/skills/course-author/test/fixtures/naming-negative");

function loadFixtureCurriculum() {
  const filePath = path.join(fixtureDir, "curriculum.json");
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

test("N-02: Fixture naming-negative phát hiện đúng các vi phạm cụ thể của khóa thật", () => {
  const curr = loadFixtureCurriculum();
  const problems = lintCurriculumData(curr, { videos: [] });

  // 1. Mọi module đều vượt MAX_MODULE_TITLE_CHARS = 50
  for (const modId of ["M1", "M2", "M3", "M4"]) {
    const hasModLen = problems.some(
      (p) => p.startsWith(`${modId}: độ-dài-tiêu-đề`) && p.includes("tối đa 50")
    );
    assert.ok(hasModLen, `Module ${modId} phải bị báo lỗi độ-dài-tiêu-đề (> 50)`);
  }

  // 2. L1-4 "Tình huống trắc nghiệm: ..."
  assert.ok(
    problems.some((p) => p.startsWith("L1-4: nhãn-hai-chấm")),
    "L1-4 phải có lỗi nhãn-hai-chấm"
  );
  assert.ok(
    problems.some((p) => p.startsWith("L1-4: tiền-tố-bị-cấm")),
    "L1-4 phải có lỗi tiền-tố-bị-cấm"
  );

  // 3. L2-4 "Trắc nghiệm đánh giá: ..."
  assert.ok(
    problems.some((p) => p.startsWith("L2-4: nhãn-hai-chấm")),
    "L2-4 phải có lỗi nhãn-hai-chấm"
  );
  assert.ok(
    problems.some((p) => p.startsWith("L2-4: tiền-tố-bị-cấm")),
    "L2-4 phải có lỗi tiền-tố-bị-cấm"
  );

  // 4. L4-3 "Tự kiểm tổng hợp: ..."
  assert.ok(
    problems.some((p) => p.startsWith("L4-3: nhãn-hai-chấm")),
    "L4-3 phải có lỗi nhãn-hai-chấm"
  );
  assert.ok(
    problems.some((p) => p.startsWith("L4-3: tiền-tố-bị-cấm")),
    "L4-3 phải có lỗi tiền-tố-bị-cấm"
  );

  // 5. L3-2 "Điền modifier onlyOwner..." (74-75 ký tự, vượt trần 60)
  assert.ok(
    problems.some((p) => p.startsWith("L3-2: độ-dài-tiêu-đề") && p.includes("tối đa 60")),
    "L3-2 phải có lỗi độ-dài-tiêu-đề (> 60)"
  );

  // 6. L3-1 "Bẫy Phishing SWC-115: Tại sao..." (nhãn rồi dấu hai chấm)
  assert.ok(
    problems.some((p) => p.startsWith("L3-1: nhãn-hai-chấm")),
    "L3-1 phải có lỗi nhãn-hai-chấm"
  );
});

test("N-03: loadForbiddenPrefixes đọc đúng formats từ src/locales/vi/courses.json và ném lỗi khi thiếu file", () => {
  const prefixes = loadForbiddenPrefixes();
  // Khóa thật từ courses.json
  assert.ok(prefixes.includes("Bài đọc"));
  assert.ok(prefixes.includes("Video"));
  assert.ok(prefixes.includes("Trắc nghiệm"));
  assert.ok(prefixes.includes("Thực hành"));
  assert.ok(prefixes.includes("Bài tập code"));
  // Cộng thêm theo đặc tả
  assert.ok(prefixes.includes("Quiz"));
  assert.ok(prefixes.includes("Bài kiểm tra"));
  assert.ok(prefixes.includes("Tự kiểm"));
  assert.ok(prefixes.includes("Tình huống"));

  // Không đọc được file phải ném lỗi rõ ràng, không dùng fallback ghi tay
  assert.throws(
    () => loadForbiddenPrefixes("path/khong/ton/tai.json"),
    /Không đọc được file locales/
  );
});

test("N-03: Kiểm tra mẫu nhãn rồi dấu hai chấm ở đầu tên (^[^:]{1,40}:\\s)", () => {
  // Test từ chối
  for (const badTitle of [
    "Trắc nghiệm đánh giá: So sánh CEI",
    "Bẫy Phishing SWC-115: Tại sao tx.origin lừa được",
    "Tình huống: tx.origin",
    "Lý thuyết cốt lõi: Khái niệm EVM",
  ]) {
    assert.ok(LABEL_COLON_REGEX.test(badTitle), `Mẫu "${badTitle}" phải khớp LABEL_COLON_REGEX`);
  }

  // Test chấp nhận
  for (const goodTitle of [
    "Vá lỗ hổng rút tiền bằng thứ tự kiểm–cập nhật–gọi",
    "Dùng ReentrancyGuard chặn gọi lại chéo hàm",
    "Storage, Calldata & Memory",
  ]) {
    assert.ok(!LABEL_COLON_REGEX.test(goodTitle), `Tiêu đề chuẩn "${goodTitle}" không được khớp LABEL_COLON_REGEX`);
  }
});

test("N-03: Tiền tố bị cấm khớp ở đầu tên không cần dấu hai chấm theo sau", () => {
  const curr = loadFixtureCurriculum();

  // Test từ chối: không cần dấu hai chấm vẫn bị bắt
  const rejectedTitles = [
    "Quiz tổng hợp",
    "Trắc nghiệm đánh giá: So sánh CEI",
    "Tình huống: tx.origin",
    "Bài kiểm tra cuối module",
    "Tự kiểm kiến thức an toàn",
    "Video hướng dẫn cấu hình",
  ];

  for (const bad of rejectedTitles) {
    curr.modules[0].lessons[0].title = bad;
    const problems = lintCurriculumData(curr, { videos: [] });
    const hasForbidden = problems.some(
      (p) => p.includes("L1-1") && p.includes("tiền-tố-bị-cấm")
    );
    assert.ok(hasForbidden, `Tiêu đề "${bad}" phải bị báo lỗi tiền-tố-bị-cấm`);
  }

  // Test chấp nhận
  const acceptedTitles = [
    "Vá lỗ hổng rút tiền bằng thứ tự kiểm–cập nhật–gọi",
    "Dùng ReentrancyGuard chặn gọi lại chéo hàm",
    "Storage, Calldata & Memory",
  ];
  for (const good of acceptedTitles) {
    curr.modules[0].lessons[0].title = good;
    const problems = lintCurriculumData(curr, { videos: [] });
    const hasForbidden = problems.some(
      (p) => p.includes("L1-1") && p.includes("tiền-tố-bị-cấm")
    );
    assert.ok(!hasForbidden, `Tiêu đề chuẩn "${good}" không được bị báo lỗi tiền-tố-bị-cấm`);
  }
});

test("N-04: Trần độ dài module (50) và lesson (60)", () => {
  assert.strictEqual(MAX_MODULE_TITLE_CHARS, 50, "MAX_MODULE_TITLE_CHARS phải là 50");
  assert.strictEqual(MAX_LESSON_TITLE_CHARS, 60, "MAX_LESSON_TITLE_CHARS phải là 60");

  const curr = loadFixtureCurriculum();
  curr.modules[0].title = "A".repeat(51);
  curr.modules[0].lessons[0].title = "B".repeat(61);

  const problems = lintCurriculumData(curr, { videos: [] });
  assert.ok(problems.some((p) => p.includes("M1") && p.includes("độ-dài-tiêu-đề") && p.includes("tối đa 50")));
  assert.ok(problems.some((p) => p.includes("L1-1") && p.includes("độ-dài-tiêu-đề") && p.includes("tối đa 60")));
});

test("N-01: Lint từ chối module title có tiền tố đánh số (Module 1, Chương 2, 1.)", () => {
  for (const prefix of ["Module 1: ", "Chương 2 - ", "Phần 3: ", "1. "]) {
    const curr = loadFixtureCurriculum();
    curr.modules[0].title = prefix + "Khái niệm Reentrancy";
    const problems = lintCurriculumData(curr, { videos: [] });
    const p = problems.find((x) => x.includes("M1") && x.includes("đánh-số-tiêu-đề"));
    assert.ok(p, `Tiền tố "${prefix}" phải bị báo lỗi đánh-số-tiêu-đề`);
  }
});

test("N-01: Lint từ chối lesson title có tiền tố đánh số (Bài 1, Lesson 2, L1-1, 1.1)", () => {
  for (const prefix of ["Bài 1: ", "Lesson 2 - ", "L1-1: ", "1.1. "]) {
    const curr = loadFixtureCurriculum();
    curr.modules[0].lessons[0].title = prefix + "Cơ chế EVM và bẫy Reentrancy";
    const problems = lintCurriculumData(curr, { videos: [] });
    const p = problems.find((x) => x.includes("L1-1") && x.includes("đánh-số-tiêu-đề"));
    assert.ok(p, `Tiền tố "${prefix}" phải bị báo lỗi đánh-số-tiêu-đề`);
  }
});

test("N-01: Lint từ chối lesson title có mẫu nhãn trong ngoặc vuông ([Video], [Lý thuyết])", () => {
  for (const tag of ["[Video] ", "[Lý thuyết]: ", "[Thực hành] "]) {
    const curr = loadFixtureCurriculum();
    curr.modules[0].lessons[0].title = tag + "Luồng trao quyền EVM và cơ chế tấn công";
    const problems = lintCurriculumData(curr, { videos: [] });
    const p = problems.find((x) => x.includes("L1-1") && x.includes("nhãn-tiêu-đề"));
    assert.ok(p, `Mẫu nhãn "${tag}" phải bị báo lỗi nhãn-tiêu-đề`);
  }
});

test("N-01: Lint từ chối hai module trùng tên trong khóa", () => {
  const curr = loadFixtureCurriculum();
  curr.modules[1].title = curr.modules[0].title;
  const problems = lintCurriculumData(curr, { videos: [] });
  const p = problems.find((x) => x.includes("M2") && x.includes("trùng-tiêu-đề"));
  assert.ok(p, "Phải báo lỗi trùng tiêu đề module");
});

test("N-01: Lint từ chối hai lesson trùng tên trong khóa", () => {
  const curr = loadFixtureCurriculum();
  curr.modules[0].lessons[1].title = curr.modules[0].lessons[0].title;
  const problems = lintCurriculumData(curr, { videos: [] });
  const p = problems.find((x) => x.includes("L1-2") && x.includes("trùng-tiêu-đề"));
  assert.ok(p, "Phải báo lỗi trùng tiêu đề lesson");
});

test("N-01: lesson-lint báo lỗi khi tên lesson trong file lesson không khớp curriculum", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lesson-lint-naming-"));
  try {
    const lessonsDir = path.join(tmpDir, "lessons");
    fs.mkdirSync(lessonsDir, { recursive: true });

    const curriculum = {
      modules: [
        {
          module_id: "M1",
          title: "Module thử nghiệm",
          lessons: [
            { lesson_id: "L1-1", title: "Tiêu đề chuẩn trong curriculum", type: "article", target_minutes: 5 },
          ],
        },
      ],
    };
    fs.writeFileSync(path.join(tmpDir, "curriculum.json"), JSON.stringify(curriculum, null, 2));

    const lessonContent = {
      lesson_id: "L1-1",
      title: "Tiêu đề bị sửa khác curriculum",
      article: { description_markdown: "Nội dung bài học hợp lệ." },
    };
    fs.writeFileSync(path.join(lessonsDir, "L1-1.json"), JSON.stringify(lessonContent, null, 2));

    const scriptPath = path.join(rootDir, ".claude/skills/course-author/scripts/lesson-lint.mjs");
    try {
      execSync(`node ${scriptPath} ${tmpDir} L1-1`, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
      assert.fail("lesson-lint phải thoát lỗi khi tiêu đề không khớp");
    } catch (err) {
      const output = err.stdout?.toString() ?? "";
      assert.ok(
        output.includes("khớp-tiêu-đề"),
        "Phải báo lỗi khớp-tiêu-đề trong output: " + output
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("T7: bỏ giới hạn 26 module; formatPartLetter & computeLabels khớp app (25->Z, 26->AA, 27->AB, 51->AZ, 52->BA)", () => {
  assert.equal(formatPartLetter(0), "A");
  assert.equal(formatPartLetter(25), "Z");
  assert.equal(formatPartLetter(26), "AA");
  assert.equal(formatPartLetter(27), "AB");
  assert.equal(formatPartLetter(51), "AZ");
  assert.equal(formatPartLetter(52), "BA");

  const makeModules = (count) =>
    Array.from({ length: count }, (_, idx) => ({
      module_id: `M${idx + 1}`,
      title: `Thực hiện tác vụ kỹ thuật số ${idx + 1}`,
      lessons: [{ lesson_id: `L${idx + 1}-1`, title: `Phân tích tình huống số ${idx + 1}`, type: "article" }],
    }));

  const curr53 = { modules: makeModules(53), no_video_reason: "Không cần video" };
  const probs53 = lintCurriculumData(curr53, { videos: [] });
  assert.equal(probs53.length, 0, "53 module hợp lệ phải pass: " + probs53.join("; "));

  const labels53 = computeLabels(curr53);
  assert.equal(labels53.modules.M26, "Part Z");
  assert.equal(labels53.modules.M27, "Part AA");
  assert.equal(labels53.lessons["L27-1"], "Part AA, Bài 1");
  assert.equal(labels53.modules.M28, "Part AB");
  assert.equal(labels53.modules.M52, "Part AZ");
  assert.equal(labels53.modules.M53, "Part BA");
  assert.equal(labels53.lessons["L53-1"], "Part BA, Bài 1");
});

test("T7: relabel & referencesLesson hỗ trợ nhãn nhiều chữ cái, không khớp nhầm Part AB với Part A và không nhận chữ thường", () => {
  const curr = {
    modules: [
      { module_id: "M1", lessons: [{ lesson_id: "L1-1" }] }, // kẹt hết (Part A bị bỏ)
      ...Array.from({ length: 27 }, (_, idx) => ({
        module_id: `M${idx + 2}`,
        lessons: [
          { lesson_id: `L${idx + 2}-1` },
          { lesson_id: `L${idx + 2}-2` },
        ],
      })),
    ],
  };
  // M1 (idx 0 = Part A) kẹt hết -> M27 (idx 26 = Part AA) dồn về Part Z; M28 (idx 27 = Part AB) dồn về Part AA (riêng bài 1 của M28 kẹt nên bài 2 thành Bài 1).
  const stuck = new Set(["L1-1", "L28-1"]);
  const relabel = buildRelabeler(curr, stuck);

  // Dạng đơn, gộp, độc lập với nhãn nhiều chữ cái
  assert.equal(
    relabel("Xem lại Part AB, Bài 2 và Part AB (Bài 2) rồi sang Part AB để nối tiếp Part AA, Bài 1."),
    "Xem lại Part AA, Bài 1 và Part AA (Bài 1) rồi sang Part AA để nối tiếp Part Z, Bài 1.",
  );

  // Không khớp nhầm Part AB thành Part A, và không nhận chữ thường "Part one (...)" hay "Part of, Bài 1"
  assert.equal(referencesLesson("Đọc Part AB, Bài 2", "A", 2), false);
  assert.equal(referencesLesson("Đọc Part AB (Bài 2)", "A", 2), false);
  assert.equal(referencesLesson("Đọc Part AB, Bài 2", "AB", 2), true);
  assert.equal(referencesLesson("Đọc Part aa, Bài 2", "AA", 2), false);
  assert.equal(
    relabel("Part one (1, 2) và Part of, Bài 1 vẫn giữ nguyên."),
    "Part one (1, 2) và Part of, Bài 1 vẫn giữ nguyên.",
  );
});

test("T7: lesson-lint nhận Part AA, Bài 1 hợp lệ trong labels.json và chặn nhãn sai / chữ thường", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t7-lesson-lint-aa-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "lessons"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "labels.json"),
      JSON.stringify({
        modules: { M27: "Part AA" },
        lessons: { "L27-1": "Part AA, Bài 1", "L27-2": "Part AA, Bài 2" },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, "curriculum.json"),
      JSON.stringify({
        modules: [
          {
            module_id: "M27",
            lessons: [
              { lesson_id: "L27-1", title: "Bài một", type: "article" },
              { lesson_id: "L27-2", title: "Bài hai", type: "article" },
            ],
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, "lessons", "L27-1.json"),
      JSON.stringify({
        lesson_id: "L27-1",
        title: "Bài một",
        article: { description_markdown: "Bạn mở Part AA, Bài 1 và ôn Part AA (Bài 1, Bài 2)." },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, "lessons", "L27-2.json"),
      JSON.stringify({
        lesson_id: "L27-2",
        title: "Bài hai",
        article: { description_markdown: "Sai nhãn Part AA, Bài 9 và sai chữ thường Part of, Bài 1 và Part aa, Bài 1." },
      }),
    );

    const lintScript = path.join(rootDir, ".claude/skills/course-author/scripts/lesson-lint.mjs");
    const okOut = execSync(`node "${lintScript}" "${tmpDir}" L27-1`, { encoding: "utf8" });
    assert.match(okOut, /^ok/m);

    let errOut = "";
    let exitCode = 0;
    try {
      execSync(`node "${lintScript}" "${tmpDir}" L27-2`, { encoding: "utf8" });
    } catch (e) {
      exitCode = e.status ?? 1;
      errOut = e.stdout?.toString() ?? "";
    }
    assert.equal(exitCode, 1);
    assert.match(errOut, /"Part AA, Bài 9" không có trong labels\.json/);
    assert.match(errOut, /"Bài 1" tham chiếu bài ngoài dạng chuẩn/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("N-05: Lint từ chối tiền tố thao tác UI (Điền ...) và chi tiết số thứ tự ví dụ hẹp (ở lượt hai)", () => {
  const curr = loadFixtureCurriculum();
  curr.modules[0].lessons[0].title = "Điền logic tính token và cắt lịch sử";
  const p1 = lintCurriculumData(curr, { videos: [] });
  assert.ok(p1.some((p) => p.includes("L1-1") && p.includes("thao-tác-ui-tiêu-đề")));

  curr.modules[0].lessons[0].title = "Vì sao LLM quên hội thoại ở lượt hai";
  const p2 = lintCurriculumData(curr, { videos: [] });
  assert.ok(p2.some((p) => p.includes("L1-1") && p.includes("ví-dụ-cố-định-tiêu-đề")));

  curr.modules[0].lessons[0].title = "Cách LLM API xử lý hội thoại stateless";
  const p3 = lintCurriculumData(curr, { videos: [] });
  assert.equal(p3.some((p) => p.includes("L1-1") && (p.includes("thao-tác-ui-tiêu-đề") || p.includes("ví-dụ-cố-định-tiêu-đề"))), false);
});

test("N-06: Lint kiểm tra brief.title ngắn gọn (<= 45 ký tự và không liệt kê X: A, B, C)", () => {
  const curr = loadFixtureCurriculum();
  const longBad = lintCurriculumData(curr, { videos: [] }, {
    brief: { title: "Kỹ sư AI Thực chiến: LLM API, Tool Calling, RAG, AI Coding và Vận hành" },
  });
  assert.ok(longBad.some((p) => p.includes("độ-dài-tiêu-đề-khóa")));
  assert.ok(longBad.some((p) => p.includes("liệt-kê-tiêu-đề-khóa")));

  const good = lintCurriculumData(curr, { videos: [] }, {
    brief: { title: "AI Engineer: Thiết kế & Vận hành" },
  });
  assert.equal(good.some((p) => p.includes("tiêu-đề-khóa")), false);
});
