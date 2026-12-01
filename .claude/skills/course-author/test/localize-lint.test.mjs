import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  extractFencedCodeBlocks,
  extractInlineCodeSpans,
  findEnglishLeaks,
  lintLocalizedCourse,
  lintLocalizedCourseMeta,
  lintLocalizedLesson,
} from "../scripts/localize-lint.mjs";

const CANONICAL_ARTICLE = {
  lesson_id: "L1-1",
  title: "Stateless LLM Requests",
  short_description: "Inspect why clients resend context on every request.",
  summary: "APIs stay stateless by design.",
  resources: [{ title: "OpenAI API Docs", url: "https://platform.openai.com/docs" }],
  article: {
    description_markdown: [
      "Before you begin, see Part A, Lesson 2 later.",
      "",
      "```ts",
      "const res = await fetch('/api');",
      "```",
      "",
      "```text output",
      "200 OK",
      "```",
      "",
      "![Flow](diagram:flow-main)",
    ].join("\n"),
    diagrams: [
      {
        id: "flow-main",
        alt: "Client sends prompt to API.",
        nodes: [
          { id: "n1", label: "Client App" },
          { id: "n2", label: "LLM API" },
        ],
        edges: [{ from: "n1", to: "n2", label: "POST request" }],
      },
    ],
  },
  video: null,
  quiz: null,
  code: null,
  practice: null,
};

const CANONICAL_FILL = {
  lesson_id: "L1-2",
  title: "Trim History",
  short_description: "Keep context within token limits.",
  summary: "Keep system message first.",
  resources: [],
  article: null,
  video: null,
  quiz: null,
  code: {
    mode: "fill",
    instructions: "Keep system prompt and latest turn inside budget.\n\n```ts illustrative\nkeepLast(msgs, 4)\n```",
    hints: ["Keep `system` element intact."],
    blanks: [{ id: "b1", accepted_answers: ["msgs.slice(-2)"], feedback: "Include two recent items." }],
    tests: [],
  },
  practice: null,
};

const VALID_BY_LOCALE = {
  vi: {
    lesson_id: "L1-1",
    locale: "vi",
    title: "Request LLM không lưu trạng thái",
    short_description: "Xem vì sao client phải gửi lại ngữ cảnh ở mỗi lượt.",
    summary: "API LLM không tự lưu lịch sử hội thoại.",
    resources: [{ title: "Tài liệu OpenAI API", url: "https://platform.openai.com/docs" }],
    article: {
      description_markdown: [
        "Trước khi bắt đầu, bạn sẽ dùng lại phần này ở Part A, Bài 2.",
        "",
        "```ts",
        "const res = await fetch('/api');",
        "```",
        "",
        "```text output",
        "200 OK",
        "```",
        "",
        "![Luồng gửi request](diagram:flow-main)",
      ].join("\n"),
      diagrams: [
        {
          id: "flow-main",
          alt: "Client gửi request tới LLM API.",
          nodes: [
            { id: "n1", label: "Client App" },
            { id: "n2", label: "LLM API" },
          ],
          edges: [{ from: "n1", to: "n2", label: "Gửi POST" }],
        },
      ],
    },
    video: null,
    quiz: null,
    code: null,
    practice: null,
  },
  ja: {
    lesson_id: "L1-1",
    locale: "ja",
    title: "ステートレスなLLMリクエスト",
    short_description: "各リクエストでクライアントが履歴を再送する理由を確認します。",
    summary: "APIはリクエスト間で状態を保持しません。",
    resources: [{ title: "OpenAI APIドキュメント", url: "https://platform.openai.com/docs" }],
    article: {
      description_markdown: [
        "続きの実装は Part A, レッスン 2 で扱います。",
        "",
        "```ts",
        "const res = await fetch('/api');",
        "```",
        "",
        "```text output",
        "200 OK",
        "```",
        "",
        "![処理フロー](diagram:flow-main)",
      ].join("\n"),
      diagrams: [
        {
          id: "flow-main",
          alt: "クライアントからAPIへリクエストを送信します。",
          nodes: [
            { id: "n1", label: "クライアント" },
            { id: "n2", label: "LLM API" },
          ],
          edges: [{ from: "n1", to: "n2", label: "POST送信" }],
        },
      ],
    },
    video: null,
    quiz: null,
    code: null,
    practice: null,
  },
  ko: {
    lesson_id: "L1-1",
    locale: "ko",
    title: "무상태 LLM 요청 구조",
    short_description: "요청마다 클라이언트가 문맥을 다시 보내야 하는 이유를 살펴봅니다.",
    summary: "API는 이전 대화를 서버에 저장하지 않습니다.",
    resources: [{ title: "OpenAI API 문서", url: "https://platform.openai.com/docs" }],
    article: {
      description_markdown: [
        "이어지는 실습은 Part A, 레슨 2 에서 진행합니다.",
        "",
        "```ts",
        "const res = await fetch('/api');",
        "```",
        "",
        "```text output",
        "200 OK",
        "```",
        "",
        "![요청 흐름](diagram:flow-main)",
      ].join("\n"),
      diagrams: [
        {
          id: "flow-main",
          alt: "클라이언트가 API로 요청을 전송합니다.",
          nodes: [
            { id: "n1", label: "클라이언트" },
            { id: "n2", label: "LLM API" },
          ],
          edges: [{ from: "n1", to: "n2", label: "POST 요청" }],
        },
      ],
    },
    video: null,
    quiz: null,
    code: null,
    practice: null,
  },
  "zh-CN": {
    lesson_id: "L1-1",
    locale: "zh-CN",
    title: "无状态 LLM 请求",
    short_description: "客户端必须在每次请求中重新发送上下文并处理响应。",
    summary: "软件接口默认不会保存历史信息。",
    resources: [{ title: "OpenAI API 文档", url: "https://platform.openai.com/docs" }],
    article: {
      description_markdown: [
        "后续步骤会在 Part A, 课时 2 继续展开，查看内存中的消息列表。",
        "",
        "```ts",
        "const res = await fetch('/api');",
        "```",
        "",
        "```text output",
        "200 OK",
        "```",
        "",
        "![请求流程图](diagram:flow-main)",
      ].join("\n"),
      diagrams: [
        {
          id: "flow-main",
          alt: "客户端向接口发送请求。",
          nodes: [
            { id: "n1", label: "客户端软件" },
            { id: "n2", label: "LLM API" },
          ],
          edges: [{ from: "n1", to: "n2", label: "POST 请求" }],
        },
      ],
    },
    video: null,
    quiz: null,
    code: null,
    practice: null,
  },
  "zh-TW": {
    lesson_id: "L1-1",
    locale: "zh-TW",
    title: "無狀態 LLM 請求",
    short_description: "用戶端必須在每次請求中重新送出上下文與訊息。",
    summary: "介面不會預設保留前幾輪對話狀態。",
    resources: [{ title: "OpenAI API 文件", url: "https://platform.openai.com/docs" }],
    article: {
      description_markdown: [
        "後續練習會在 Part A, 單元 2 繼續，檢查記憶體中的程式碼變數。",
        "",
        "```ts",
        "const res = await fetch('/api');",
        "```",
        "",
        "```text output",
        "200 OK",
        "```",
        "",
        "![請求流程圖](diagram:flow-main)",
      ].join("\n"),
      diagrams: [
        {
          id: "flow-main",
          alt: "用戶端向伺服器介面送出請求。",
          nodes: [
            { id: "n1", label: "用戶端軟體" },
            { id: "n2", label: "LLM API" },
          ],
          edges: [{ from: "n1", to: "n2", label: "POST 請求" }],
        },
      ],
    },
    video: null,
    quiz: null,
    code: null,
    practice: null,
  },
  es: {
    lesson_id: "L1-1",
    locale: "es",
    title: "Peticiones LLM sin estado",
    short_description: "Comprueba por qué tu cliente reenvía el historial en cada petición.",
    summary: "La API no conserva memoria entre turnos.",
    resources: [{ title: "Documentación de OpenAI API", url: "https://platform.openai.com/docs" }],
    article: {
      description_markdown: [
        "Luego verás cómo aplicarlo en Part A, Lección 2.",
        "",
        "```ts",
        "const res = await fetch('/api');",
        "```",
        "",
        "```text output",
        "200 OK",
        "```",
        "",
        "![Flujo de petición](diagram:flow-main)",
      ].join("\n"),
      diagrams: [
        {
          id: "flow-main",
          alt: "El cliente envía la petición a la API.",
          nodes: [
            { id: "n1", label: "Cliente" },
            { id: "n2", label: "LLM API" },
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

test("extractFencedCodeBlocks & findEnglishLeaks behave identically to structural spec", () => {
  const blocks = extractFencedCodeBlocks(CANONICAL_ARTICLE.article.description_markdown);
  assert.equal(blocks.length, 2);
  assert.match(blocks[0], /^ts\n/);
  assert.match(blocks[1], /^text output\n200 OK$/);

  assert.deepEqual(findEnglishLeaks("Sử dụng `fetch and retry` với Rust and Cargo."), []);
  assert.deepEqual(findEnglishLeaks("Gửi payload with dữ liệu."), ["with"]);
});

test("lintLocalizedLesson passes all 6 clean locales", () => {
  const validViLabels = new Set(["Part A, Bài 1", "Part A, Bài 2"]);
  for (const [loc, locLesson] of Object.entries(VALID_BY_LOCALE)) {
    const errs = lintLocalizedLesson(CANONICAL_ARTICLE, locLesson, loc, { validViLabels });
    assert.deepEqual(errs, [], `Unexpected errors for ${loc}: ${errs.join("; ")}`);
  }
});

test("lintLocalizedLesson rejects structural and locale-hygiene violations", () => {
  // 1. Altered fenced code block
  const alteredCode = structuredClone(VALID_BY_LOCALE.vi);
  alteredCode.article.description_markdown = alteredCode.article.description_markdown.replace("/api", "/v2");
  assert.match(lintLocalizedLesson(CANONICAL_ARTICLE, alteredCode, "vi").join("\n"), /code-block-biến-đổi/);

  // 2. Diagram edge mismatch
  const badEdge = structuredClone(VALID_BY_LOCALE.es);
  badEdge.article.diagrams[0].edges = [{ from: "n2", to: "n1", label: "Reverse" }];
  assert.match(lintLocalizedLesson(CANONICAL_ARTICLE, badEdge, "es").join("\n"), /sơ-đồ-edges/);

  // 3. Vietnamese banned pronoun + calque + untranslated label
  const badVi = structuredClone(VALID_BY_LOCALE.vi);
  badVi.article.description_markdown = badVi.article.description_markdown.replace(
    "bạn sẽ dùng lại phần này ở Part A, Bài 2",
    "mình sẽ gọi lời gọi API và xem Part A, Lesson 2",
  );
  const viErrs = lintLocalizedLesson(CANONICAL_ARTICLE, badVi, "vi").join("\n");
  assert.match(viErrs, /xưng-hô/);
  assert.match(viErrs, /thuật-ngữ/);
  assert.match(viErrs, /nhãn-bài-chưa-dịch/);

  // 4. zh-TW rejects Mainland IT terminology and simplified chars
  const badTw = structuredClone(VALID_BY_LOCALE["zh-TW"]);
  badTw.short_description = "检查软件中的内存信息并查看这个视频。";
  const twErrs = lintLocalizedLesson(CANONICAL_ARTICLE, badTw, "zh-TW").join("\n");
  assert.match(twErrs, /thuật-ngữ-đại-lục/);
  assert.match(twErrs, /ký-tự-giản-thể/);

  // 5. zh-CN rejects Taiwan-only terminology
  const badCn = structuredClone(VALID_BY_LOCALE["zh-CN"]);
  badCn.short_description = "检查軟體中的記憶體資訊。";
  assert.match(lintLocalizedLesson(CANONICAL_ARTICLE, badCn, "zh-CN").join("\n"), /thuật-ngữ-đài-loan/);

  // 6. ja / ko missing native script on long prose & English function-word leak
  const badJa = structuredClone(VALID_BY_LOCALE.ja);
  badJa.short_description = "Client sends context and history for next stateless request.";
  const jaErrs = lintLocalizedLesson(CANONICAL_ARTICLE, badJa, "ja").join("\n");
  assert.match(jaErrs, /thiếu-tiếng-nhật/);
  assert.match(jaErrs, /rò-tiếng-anh/);

  const badKo = structuredClone(VALID_BY_LOCALE.ko);
  badKo.short_description = "Client sends context and history for next stateless request.";
  assert.match(lintLocalizedLesson(CANONICAL_ARTICLE, badKo, "ko").join("\n"), /thiếu-tiếng-hàn/);

  // 7. Code blank leak rejection
  const leakCode = {
    lesson_id: "L1-2",
    locale: "vi",
    title: "Cắt lịch sử",
    short_description: "Giữ system prompt trong ngưỡng token.",
    summary: "Cắt bớt lượt cũ.",
    resources: [],
    article: null,
    video: null,
    quiz: null,
    code: {
      instructions: "Giữ system prompt.\n\n```ts illustrative\nkeepLast(msgs, 4)\n```",
      hints: ["Dùng slice từ cuối mảng."],
      blanks: [{ id: "b1", feedback: "Hãy điền msgs.slice(-2) vào đây nhé." }],
      tests: [],
    },
    practice: null,
  };
  assert.match(lintLocalizedLesson(CANONICAL_FILL, leakCode, "vi").join("\n"), /fill-lộ-đáp-án/);
});

test("lintLocalizedCourseMeta validates outcomes, sections, and final_assignment parity", () => {
  const curriculum = {
    outcomes: [{ outcome_id: "O1", text: "Trace requests" }],
    modules: [{ module_id: "M1", title: "Stateless API", description: "Intro" }],
  };
  const finalAssignment = { title: "Final", description: "Desc", instructions: "Inst" };
  const badMeta = {
    locale: "ja",
    course: {
      title: "API基礎",
      short_description: "APIの基礎を学びます。",
      description: "ステートレスAPIの基礎を身につけます。",
      learning_outcomes: ["リクエスト構造を追跡する"],
      final_assignment_title: null,
      final_assignment_description: null,
      final_assignment_instructions: null,
    },
    sections: [{ module_id: "M1", title: "基礎", description: "最初のモジュールです。" }],
  };
  assert.match(
    lintLocalizedCourseMeta(curriculum, finalAssignment, badMeta, "ja").join("\n"),
    /thiếu-bài-cuối-khóa/,
  );
});

test("localize-lint checks inline backticks and fails closed on missing dirs/files", () => {
  const canonPractice = {
    lesson_id: "L1-5",
    title: "Install deps",
    short_description: "Run deterministic install.",
    summary: "Use lockfile install.",
    resources: [],
    article: null,
    video: null,
    quiz: null,
    code: null,
    practice: {
      instructions_markdown: "Run `npm ci` inside project root.",
      checklist_items: [
        { id: "s1", title: "Install", action: "Run `npm ci`", expected: "Installs exact versions", record: "Done", common_errors: ["Check node"] },
      ],
    },
  };
  const mutatedInline = {
    lesson_id: "L1-5",
    locale: "vi",
    title: "Cài đặt",
    short_description: "Chạy cài đặt cố định.",
    summary: "Dùng lockfile.",
    resources: [],
    article: null,
    video: null,
    quiz: null,
    code: null,
    practice: {
      instructions_markdown: "Chạy `npm uninstall` ở thư mục gốc dự án.",
      checklist_items: [
        { id: "s1", title: "Cài gói", action: "Chạy `npm ci`", expected: "Cài đúng phiên bản", record: "Xong", common_errors: ["Kiểm tra node"] },
      ],
    },
  };
  assert.deepEqual(extractInlineCodeSpans("Run `npm ci` cleanly"), ["npm ci"]);
  assert.match(lintLocalizedLesson(canonPractice, mutatedInline, "vi").join("\n"), /inline-code-biến-đổi/);

  const missingDirErrs = lintLocalizedCourse(path.join(os.tmpdir(), "nonexistent-corelia-course-xyz"), { locale: "vi" });
  assert.ok(missingDirErrs.length > 0);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "corelia-llint-"));
  try {
    fs.writeFileSync(path.join(tmp, "curriculum.json"), JSON.stringify({ modules: [{ module_id: "M1", lessons: [{ lesson_id: "L1-1" }] }] }));
    assert.ok(lintLocalizedCourse(tmp, { locale: "vi" }).some((e) => e.includes("thiếu-thư-mục")));

    fs.mkdirSync(path.join(tmp, "locales", "vi", "lessons"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "locales", "vi", "course.json"),
      JSON.stringify({ locale: "vi", course: { title: "A", short_description: "B", description: "C", learning_outcomes: [] }, sections: [{ module_id: "M1", title: "T", description: "D" }] }),
    );
    assert.ok(lintLocalizedCourse(tmp, { locale: "vi" }).some((e) => e.includes("thiếu-file-gốc")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("localize-lint detects mutated fenced code blocks inside localized quiz prompt, explanation, and options", () => {
  const canonQuiz = {
    lesson_id: "L1-2",
    title: "Predict stdout",
    short_description: "Trace printed output.",
    summary: "Trace execution order.",
    resources: [],
    article: null,
    video: null,
    code: null,
    practice: null,
    quiz: {
      questions: [
        {
          id: "q1",
          prompt: "What does this print?\n\n```js\nconsole.log(1);\n```",
          options: [
            { id: "a", text: "Outputs:\n\n```text\n1\n```" },
            { id: "b", text: "Outputs:\n\n```text\n2\n```" },
          ],
          correct_index: 0,
          explanation: "Runs synchronously:\n\n```js\nconsole.log(1);\n```",
        },
      ],
    },
  };
  const validViQuiz = {
    lesson_id: "L1-2",
    locale: "vi",
    title: "Dự đoán kết quả in ra",
    short_description: "Theo dõi thứ tự thực thi.",
    summary: "Theo dõi thứ tự chạy câu lệnh.",
    resources: [],
    article: null,
    video: null,
    code: null,
    practice: null,
    quiz: {
      questions: [
        {
          id: "q1",
          prompt: "Đoạn mã sau in ra gì?\n\n```js\nconsole.log(1);\n```",
          options: [
            { id: "a", text: "Kết quả:\n\n```text\n1\n```" },
            { id: "b", text: "Kết quả:\n\n```text\n2\n```" },
          ],
          correct_index: 0,
          explanation: "Chạy tuần tự từng dòng:\n\n```js\nconsole.log(1);\n```",
        },
      ],
    },
  };
  assert.deepEqual(lintLocalizedLesson(canonQuiz, validViQuiz, "vi"), []);

  const mutatedPrompt = structuredClone(validViQuiz);
  mutatedPrompt.quiz.questions[0].prompt = "Đoạn mã sau in ra gì?\n\n```js\nconsole.log(2);\n```";
  assert.match(lintLocalizedLesson(canonQuiz, mutatedPrompt, "vi").join("\n"), /code-block-biến-đổi.*prompt/);

  const mutatedOption = structuredClone(validViQuiz);
  mutatedOption.quiz.questions[0].options[0].text = "Kết quả:\n\n```text\n99\n```";
  assert.match(lintLocalizedLesson(canonQuiz, mutatedOption, "vi").join("\n"), /code-block-biến-đổi.*options\[0\]/);

  const mutatedExpl = structuredClone(validViQuiz);
  mutatedExpl.quiz.questions[0].explanation = "Chạy tuần tự:\n\n```js\nconsole.log(99);\n```";
  assert.match(lintLocalizedLesson(canonQuiz, mutatedExpl, "vi").join("\n"), /code-block-biến-đổi.*explanation/);
});

test("localize-lint checks inline code multiplicity, declared course locale, and all-locale label targets", () => {
  const canonDup = {
    lesson_id: "L1-1",
    title: "Reuse handle",
    short_description: "Call `open()` twice cleanly.",
    summary: "Call `open()` and `open()` safely.",
    resources: [],
    article: { description_markdown: "Call `open()` first and `open()` second.", diagrams: [] },
    video: null,
    quiz: null,
    code: null,
    practice: null,
  };
  const dupReplaced = {
    lesson_id: "L1-1",
    locale: "es",
    title: "Reusar manejador",
    short_description: "Llama `open()` dos veces seguidas.",
    summary: "Llama `open()` y `open()` de forma segura.",
    resources: [],
    article: { description_markdown: "Primero ejecuta `open()` y luego ejecuta `close()`.", diagrams: [] },
    video: null,
    quiz: null,
    code: null,
    practice: null,
  };
  const dupErrs = lintLocalizedLesson(canonDup, dupReplaced, "es").join("\n");
  assert.match(dupErrs, /inline-code-biến-đổi.*open\(\)/);
  assert.match(dupErrs, /inline-code-biến-đổi.*close\(\)/);

  // Reordering distinct inline spans still passes when counts match 1:1
  const canonReorder = {
    ...canonDup,
    article: { description_markdown: "Run `foo()` and `bar()` here.", diagrams: [] },
  };
  const locReordered = {
    ...dupReplaced,
    locale: "vi",
    short_description: "Gọi `open()` hai lần chuẩn xác.",
    summary: "Gọi `open()` cùng `open()` an toàn.",
    article: { description_markdown: "Gọi `bar()` trước rồi gọi `foo()` sau.", diagrams: [] },
  };
  assert.deepEqual(lintLocalizedLesson(canonReorder, locReordered, "vi"), []);

  // Declared locale mismatch or missing locale in course.json
  const curriculum = { modules: [{ module_id: "M1", title: "Basics", description: "Intro", lessons: [{ lesson_id: "L1-1" }] }] };
  const wrongLocaleMeta = {
    locale: "es",
    course: { title: "Title", short_description: "Short", description: "Desc", learning_outcomes: [] },
    sections: [{ module_id: "M1", title: "Basics", description: "Desc" }],
  };
  assert.match(
    lintLocalizedCourseMeta(curriculum, null, wrongLocaleMeta, "en", { requireDeclaredLocale: true }).join("\n"),
    /khớp-locale/,
  );
  const missingLocaleMeta = {
    course: { title: "Title", short_description: "Short", description: "Desc", learning_outcomes: [] },
    sections: [{ module_id: "M1", title: "Basics", description: "Desc" }],
  };
  assert.match(
    lintLocalizedCourseMeta(curriculum, null, missingLocaleMeta, "en", { requireDeclaredLocale: true }).join("\n"),
    /khớp-locale/,
  );

  // Non-vi invalid label targets caught for es (single) and en (grouped)
  const validEsLabels = new Set(["Part A, Lección 1"]);
  const badEsRef = {
    ...locReordered,
    locale: "es",
    short_description: "Usa `open()` correctamente.",
    summary: "Usa `open()` dos veces.",
    article: { description_markdown: "Consulta `foo()` y `bar()` luego en Part Z, Lección 99.", diagrams: [] },
  };
  assert.match(lintLocalizedLesson(canonReorder, badEsRef, "es", { validLabels: validEsLabels }).join("\n"), /nhãn-bài.*Lecci/);

  const validEnLabels = new Set(["Part A, Lesson 1"]);
  const badEnGroupRef = {
    ...locReordered,
    locale: "en",
    short_description: "Reuse `open()` safely.",
    summary: "Run both calls safely.",
    article: { description_markdown: "Run `foo()` and `bar()` across Part A (Lesson 1, Lesson 99).", diagrams: [] },
  };
  assert.match(lintLocalizedLesson(canonReorder, badEnGroupRef, "en", { validLabels: validEnLabels }).join("\n"), /nhãn-bài.*Lesson 99/);
});
