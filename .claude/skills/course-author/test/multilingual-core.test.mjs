import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildRelabeler,
  computeLabels,
  formatLessonLabel,
  normalizeContentLocale,
  referencesLesson,
  relabelObject,
  resolveCascadingStuckLessons,
} from "../scripts/labels-lib.mjs";
import { lintCurriculumData } from "../scripts/curriculum-lint.mjs";
import { planLocaleBackfill } from "../scripts/import-plan-lib.mjs";
import { listGatedArtifacts, recordArtifacts } from "../scripts/provenance-lib.mjs";

// Fixture ghi tay thay cho output của cm: ghi provenance như cm để import-local không chặn.
function recordFixtureProvenance(dir) {
  recordArtifacts(dir, listGatedArtifacts(dir), { source: "cm", step: "fixture" });
}

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "../../../..");
const LESSON_LINT_PATH = path.resolve(TEST_DIR, "../scripts/lesson-lint.mjs");

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "corelia-ml-core-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("labels-lib formats and relabels all 7 locales matching actual UI src/locales/*/courses.json", () => {
  for (const loc of ["en", "vi", "ja", "ko", "zh-CN", "zh-TW", "es"]) {
    const uiCourses = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "src", "locales", loc, "courses.json"), "utf8"),
    );
    const expectedNoun = uiCourses.learning.lessonNumber.replace("{{number}}", "2");
    assert.equal(formatLessonLabel("A", 2, loc), `Part A, ${expectedNoun}`, `Mismatch for locale ${loc}`);
  }
  assert.equal(normalizeContentLocale("zh-Hant", "vi"), "zh-TW");
  assert.equal(normalizeContentLocale(undefined, "vi"), "vi");

  // CJK digit boundary checks: 12 must NOT match lesson 2
  assert.equal(referencesLesson("Part A（レッスン12）", "A", 2, "ja"), false);
  assert.equal(referencesLesson("Part A（レッスン 12）", "A", 2, "ja"), false);
  assert.equal(referencesLesson("Part A, レッスン 12", "A", 2, "ja"), false);
  assert.equal(referencesLesson("Part A（レッスン 2）", "A", 2, "ja"), true);
  assert.equal(referencesLesson("Part A (레슨 12)", "A", 2, "ko"), false);
  assert.equal(referencesLesson("Part A（课时 12）", "A", 2, "zh-CN"), false);
  assert.equal(referencesLesson("Part A（單元 12）", "A", 2, "zh-TW"), false);
  assert.equal(referencesLesson("Part A（單元 2）", "A", 2, "zh-TW"), true);

  const curriculum = {
    modules: [
      {
        module_id: "M1",
        lessons: [{ lesson_id: "L1-1" }, { lesson_id: "L1-2" }, { lesson_id: "L1-3" }],
      },
      {
        module_id: "M2",
        lessons: [{ lesson_id: "L2-1" }],
      },
    ],
  };
  const enLabels = computeLabels(curriculum, { locale: "en" });
  assert.equal(enLabels.lessons["L1-2"], "Part A, Lesson 2");
  assert.equal(referencesLesson("See Part A, Lesson 2 first.", "A", 2, "en"), true);
  assert.equal(referencesLesson("See Part A (Lesson 1, Lesson 3).", "A", 3, "en"), true);
  assert.equal(referencesLesson("See Part A, Lesson 1 first.", "A", 2, "en"), false);

  const relabelEn = buildRelabeler(curriculum, new Set(["L1-2"]), { locale: "en" });
  assert.equal(relabelEn("Recall Part A, Lesson 3."), "Recall Part A, Lesson 2.");
  assert.equal(relabelEn("Topics in Part A (Lesson 1, Lesson 3)."), "Topics in Part A (Lesson 1, Lesson 2).");

  const relabelJa = buildRelabeler(
    { modules: [{ module_id: "M1", lessons: Array.from({ length: 12 }, (_, i) => ({ lesson_id: `L1-${i + 1}` })) }] },
    new Set(["L1-2"]),
    { locale: "ja" },
  );
  assert.equal(relabelJa("Part A（レッスン 1、レッスン 12）"), "Part A （レッスン 1、レッスン 11）");

  const rawMap = new Map([
    ["L1-1", { article: { description_markdown: "Intro." } }],
    ["L1-2", { article: { description_markdown: "Stuck step." } }],
    ["L1-3", { article: { description_markdown: "Depends on Part A, Lesson 2." } }],
    ["L2-1", { article: { description_markdown: "Standalone." } }],
  ]);
  const { stuckSet } = resolveCascadingStuckLessons(curriculum, new Set(["L1-2"]), rawMap, { locale: "en" });
  assert.equal(stuckSet.has("L1-3"), true);
  assert.equal(stuckSet.has("L2-1"), false);
});

test("planLocaleBackfill backfills earlier phases when new locale arrives later", () => {
  const sections = [{ module_id: "M1" }, { module_id: "M2" }];
  const lessons = [{ lesson_id: "L1-1" }, { lesson_id: "L2-1" }];
  const plan1 = planLocaleBackfill({
    committedSections: sections,
    committedLessons: lessons,
    discoveredTargetLocales: ["vi", "ja"],
    dbCourseLocales: ["vi"],
    dbSectionLocales: [{ locale: "vi", section_id: "M1" }],
    dbLessonLocales: [{ locale: "vi", lesson_id: "L1-1" }],
    isFirstImport: false,
  });
  assert.equal(plan1.hasPendingLocales, true);
  assert.deepEqual(plan1.localesToUpsert, ["vi", "ja"]);
  assert.deepEqual(plan1.sectionsByLocale.get("vi").map((s) => s.module_id), ["M2"]);
  assert.deepEqual(plan1.lessonsByLocale.get("vi").map((l) => l.lesson_id), ["L2-1"]);
  // ja was missing everywhere -> backfills M1 + M2 and L1-1 + L2-1
  assert.deepEqual(plan1.sectionsByLocale.get("ja").map((s) => s.module_id), ["M1", "M2"]);
  assert.deepEqual(plan1.lessonsByLocale.get("ja").map((l) => l.lesson_id), ["L1-1", "L2-1"]);
});

test("diagramFile preserves locale suffix even when lesson+diagram exceeds 60 chars", () => {
  const modPath = path.join(REPO_ROOT, "supabase/functions/corelia-api/studio/diagram_render.ts").replace(/\\/g, "/");
  const code = `
    import { diagramFile } from "file:///${modPath}";
    const lid = "l10-very-long-lesson-identifier-segment";
    const did = "architecture-sequence-diagram-with-long-name";
    console.log(JSON.stringify({
      en: diagramFile(lid, did, "en"),
      vi: diagramFile(lid, did, "vi"),
      zhTw: diagramFile(lid, did, "zh-TW"),
      ja: diagramFile(lid, did, "ja"),
    }));
  `;
  const run = spawnSync("deno", ["eval", "--no-config", code], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.notEqual(out.vi, out.ja);
  assert.notEqual(out.vi, out.zhTw);
  assert.match(out.vi, /_vi\.png$/);
  assert.match(out.zhTw, /_zh-TW\.png$/);
  assert.match(out.ja, /_ja\.png$/);
  assert.ok(out.zhTw.length <= 64);
});

test("curriculum-lint uses English formats and patterns when brief.language is en", () => {
  const baseResearch = {
    sources: [{ source_id: "S01", title: "Docs", url: "https://example.com" }],
    videos: [],
  };
  const baseCurr = {
    status: "draft",
    outcomes: [
      { outcome_id: "O1", text: "Trace stateless request payloads", check_lesson_ids: ["L1-2"] },
      { outcome_id: "O2", text: "Write trimmed request handler", check_lesson_ids: ["L1-3"] },
    ],
    no_video_reason: "No candidate covers this exact API payload flow cleanly.",
    no_code_reason: null,
    unused_primary_videos: [],
    modules: [
      {
        module_id: "M1",
        title: "Trace stateless conversation payloads",
        model_refs: ["API calls are stateless"],
        mental_model: "Each turn resends required history",
        description: "Build stateless request builder",
        lessons: [
          {
            lesson_id: "L1-1",
            title: "How stateless request payloads retain context",
            type: "article",
            purpose: "explanation",
            outcome_ids: ["O1"],
            target_minutes: 8,
            source_ids: ["S01"],
          },
          {
            lesson_id: "L1-2",
            title: "Quiz: stateless request order",
            type: "quiz",
            purpose: "supported_practice",
            outcome_ids: ["O1"],
            target_minutes: 5,
            pass_threshold: 60,
            review_lesson_ids: ["L1-1"],
            source_ids: ["S01"],
          },
          {
            lesson_id: "L1-3",
            title: "Fill in token window slicing logic",
            type: "code_exercise",
            purpose: "independent_practice",
            code_mode: "edit",
            reinforces: "Apply token limit slicing",
            outcome_ids: ["O2"],
            target_minutes: 10,
            source_ids: ["S01"],
          },
          {
            lesson_id: "L1-4",
            title: "Inspect turn history trimming in turn two",
            type: "quiz",
            purpose: "final_check",
            outcome_ids: ["O1"],
            target_minutes: 5,
            pass_threshold: 80,
            review_lesson_ids: ["L1-1"],
            source_ids: ["S01"],
          },
        ],
      },
    ],
  };

  const problems = lintCurriculumData(baseCurr, baseResearch, {
    brief: {
      title: "LLM API Fundamentals",
      language: "en",
      code_language: "typescript",
      mental_models: ["API calls are stateless"],
    },
  });
  const text = problems.join("\n");
  assert.match(text, /L1-2.*tiền-tố|nhãn-hai-chấm/i);
  assert.match(text, /L1-3.*động-từ-UI|Fill in/i);
  assert.match(text, /L1-4.*ví-dụ-cụ-thể|turn two/i);
});

test("lesson-lint switches rules cleanly between en and vi courses", () => {
  withTempDir((dir) => {
    fs.mkdirSync(path.join(dir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(dir, "verification"), { recursive: true });
    fs.writeFileSync(path.join(dir, "verification", "L1-1.md"), "## Tầng 1\n- ok\n");
    fs.writeFileSync(
      path.join(dir, "brief.json"),
      JSON.stringify({ slug: "demo-en", language: "en" }, null, 2),
    );
    fs.writeFileSync(
      path.join(dir, "curriculum.json"),
      JSON.stringify(
        {
          modules: [
            {
              module_id: "M1",
              lessons: [
                { lesson_id: "L1-1", title: "Stateless request payloads", type: "article", target_minutes: 10 },
                { lesson_id: "L1-2", title: "Fix stateless payload bugs", type: "article", target_minutes: 10 },
              ],
            },
          ],
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(dir, "labels.json"),
      JSON.stringify({ modules: { M1: "Part A" }, lessons: { "L1-1": "Part A, Lesson 1", "L1-2": "Part A, Lesson 2" } }),
    );
    fs.writeFileSync(
      path.join(dir, "lessons", "L1-1.json"),
      JSON.stringify({
        lesson_id: "L1-1",
        title: "Stateless request payloads",
        short_description: "Learn how stateless API requests include full conversation state.",
        summary: "Stateless requests resend prior turns explicitly.",
        resources: [],
        suggested_videos: [],
        article: {
          description_markdown: "## Requests carry history\n\nSend full history to stay stateless.\n\n```ts illustrative\nconst msgs = [{ role: 'user', content: 'hi' }];\n```\n\nAs covered next in Part A, Lesson 2.",
          diagrams: [],
        },
      }),
    );
    fs.writeFileSync(
      path.join(dir, "lessons", "L1-2.json"),
      JSON.stringify({
        lesson_id: "L1-2",
        title: "Fix stateless payload bugs",
        short_description: "Worked example: trace a failing payload",
        summary: "Bad prose.",
        resources: [],
        suggested_videos: [],
        article: {
          description_markdown: "## Mental Model\n\nRecall Lesson 1 where source page does not mention quotas.",
          diagrams: [],
        },
      }),
    );

    const passRun = spawnSync("node", [LESSON_LINT_PATH, dir, "L1-1"], { encoding: "utf8" });
    assert.equal(passRun.status, 0, passRun.stdout + passRun.stderr);

    const failRun = spawnSync("node", [LESSON_LINT_PATH, dir, "L1-2"], { encoding: "utf8" });
    assert.equal(failRun.status, 1);
    assert.match(failRun.stdout, /nhãn-khung-nội-bộ/);
    assert.match(failRun.stdout, /nhãn-bài/);
    assert.match(failRun.stdout, /rò-nội-bộ/);
  });
});

test("import-local separates English overlay diagrams on legacy vi courses and reads segment caption_evidence", () => {
  withTempDir((dir) => {
    fs.mkdirSync(path.join(dir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(dir, "locales", "en", "lessons"), { recursive: true });

    fs.writeFileSync(
      path.join(dir, "brief.json"),
      JSON.stringify({
        slug: "legacy-vi-backfill-demo",
        title: "Khóa học HTTP cơ bản",
        topic: "Cách client gửi request",
        audience: "Lập trình viên mới",
        level: "beginner",
      }),
    );
    fs.writeFileSync(
      path.join(dir, "research.json"),
      JSON.stringify({
        videos: [
          {
            video_id: "dQw4w9WgXcQ",
            title: "HTTP Request Flow | Demo Channel",
            channel: "Demo Channel",
            segments: [
              {
                start_seconds: 10,
                end_seconds: 70,
                description: "Request walk-through",
                caption_evidence: {
                  start_seconds: 10,
                  end_seconds: 70,
                  cue_count: 4,
                  cue_text_sha256: "abc123",
                  excerpt: "Send request payload.",
                  language: "en",
                },
              },
            ],
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(dir, "curriculum.json"),
      JSON.stringify({
        outcomes: [{ outcome_id: "O1", text: "Hiểu chu trình request HTTP" }],
        modules: [
          {
            module_id: "M1",
            title: "Cơ bản về HTTP",
            description: "Giới thiệu chu trình request",
            lessons: [
              { lesson_id: "L1-1", title: "Luồng request", type: "article" },
              { lesson_id: "L1-2", title: "Video minh họa", type: "video" },
            ],
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(dir, "final_assignment.json"),
      JSON.stringify({
        title: "Bài kiểm tra cuối khóa",
        description: "Tổng hợp kiến thức",
        instructions: "Hoàn thành bài nộp",
        fields: [{ id: "notes", label: "Ghi chú", type: "textarea", required: true }],
      }),
    );
    fs.writeFileSync(
      path.join(dir, "lessons", "L1-1.json"),
      JSON.stringify({
        lesson_id: "L1-1",
        title: "Luồng request",
        short_description: "Quan sát client gửi yêu cầu.",
        summary: "Client luôn gửi đủ dữ liệu.",
        resources: [],
        article: {
          description_markdown: "## Luồng cơ bản\n\nClient tạo kết nối và gửi yêu cầu tới máy chủ.\n\n![Sơ đồ luồng](diagram:flow-main)",
          diagrams: [
            {
              id: "flow-main",
              alt: "Luồng từ client tới máy chủ",
              nodes: [
                { id: "c", label: "Client", row: 0, col: 0 },
                { id: "s", label: "Server", row: 0, col: 1 },
              ],
              edges: [{ from: "c", to: "s", label: "POST" }],
            },
          ],
        },
        video: null,
        quiz: null,
        code: null,
        practice: null,
      }),
    );
    fs.writeFileSync(
      path.join(dir, "lessons", "L1-2.json"),
      JSON.stringify({
        lesson_id: "L1-2",
        title: "Video minh họa",
        short_description: "Xem luồng xử lý thực tế.",
        summary: "Đoạn video mô tả cách gửi gói tin.",
        resources: [],
        article: null,
        video: {
          video_id: "dQw4w9WgXcQ",
          youtube_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
          start_seconds: 10,
          end_seconds: 70,
          caption_evidence: {
            track: "manual",
            start_seconds: 10,
            end_seconds: 70,
            cue_count: 4,
            cue_text_sha256: "abc123",
            excerpt: "Legacy verified clip without explicit language field.",
          },
          description_markdown: "## Nội dung chính\n\nTheo dõi từng bước trong đoạn cắt từ giây 10 tới 70.",
        },
        quiz: null,
        code: null,
        practice: null,
      }),
    );
    fs.writeFileSync(
      path.join(dir, "locales", "en", "course.json"),
      JSON.stringify({
        locale: "en",
        course: {
          title: "HTTP Request Basics",
          short_description: "How clients send HTTP requests",
          description: "Hands-on fundamentals of HTTP request payloads.",
          learning_outcomes: ["Understand the HTTP request cycle"],
          final_assignment_title: "Final Project",
          final_assignment_description: "Summarize your understanding",
          final_assignment_instructions: "Submit notes",
        },
        sections: [
          {
            module_id: "M1",
            title: "HTTP Fundamentals",
            description: "Introduction to HTTP request lifecycles",
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(dir, "locales", "en", "lessons", "L1-1.json"),
      JSON.stringify({
        lesson_id: "L1-1",
        locale: "en",
        title: "Request flow",
        short_description: "Observe how clients send requests.",
        summary: "Clients transmit complete request data.",
        resources: [],
        article: {
          description_markdown: "## Basic flow\n\nClients open a connection and send payloads to the server.\n\n![Flow diagram](diagram:flow-main)",
          diagrams: [
            {
              id: "flow-main",
              alt: "Flow from client to server",
              nodes: [
                { id: "c", label: "Client", row: 0, col: 0 },
                { id: "s", label: "Server", row: 0, col: 1 },
              ],
              edges: [{ from: "c", to: "s", label: "POST" }],
            },
          ],
        },
        video: null,
        quiz: null,
        code: null,
        practice: null,
      }),
    );
    fs.writeFileSync(
      path.join(dir, "locales", "en", "lessons", "L1-2.json"),
      JSON.stringify({
        lesson_id: "L1-2",
        locale: "en",
        title: "Walkthrough video",
        short_description: "Watch the request flow.",
        summary: "Clip demonstrating packet dispatch.",
        resources: [],
        article: null,
        video: {
          description_markdown: "## Key points\n\nFollow the selected segment from second 10 to 70.",
        },
        quiz: null,
        code: null,
        practice: null,
      }),
    );

    recordFixtureProvenance(dir);
    const importScript = path.join(REPO_ROOT, ".claude/skills/course-author/scripts/import-local.ts");
    const run = spawnSync("deno", ["run", "-A", "--no-config", importScript, dir, "--dry-run"], {
      encoding: "utf8",
      cwd: REPO_ROOT,
    });
    assert.equal(run.status, 0, run.stdout + "\n" + run.stderr);
    assert.match(run.stdout, /"primary_locale": "vi"/);
    assert.match(run.stdout, /"images": 2/);
    assert.match(run.stdout, /l1-1-flow-main_vi\.png/);
    assert.match(run.stdout, /l1-1-flow-main_en\.png/);
    assert.match(run.stdout, /"has_subtitle":\s*true/);
    assert.match(run.stdout, /"subtitle_locales":\s*\["en"\]/);
  });
});

test("relabelObject preserves code fences, inline code spans, and code_exercise source fields", () => {
  const curriculum = {
    modules: [
      {
        module_id: "M1",
        lessons: [{ lesson_id: "L1-1" }, { lesson_id: "L1-2" }, { lesson_id: "L1-3" }],
      },
    ],
  };
  const relabelEn = buildRelabeler(curriculum, new Set(["L1-2"]), { locale: "en" });
  const payload = {
    description_markdown: [
      "See Part A, Lesson 3 after reading `Part A, Lesson 3`.",
      "",
      "````ts",
      'const label = "Part A, Lesson 3";',
      "````",
    ].join("\n"),
    code_exercise_config: {
      file: { path: "index.ts", starter_source: '// Keep "Part A, Lesson 3" literal\nexport const x = 1;' },
      reference_solution: '// Solution ref Part A, Lesson 3\nexport const x = 2;',
      hints: ["Matches Part A, Lesson 3"],
    },
  };
  const relabeled = relabelObject(payload, relabelEn);
  assert.match(relabeled.description_markdown, /See Part A, Lesson 2 after reading `Part A, Lesson 3`\./);
  assert.match(relabeled.description_markdown, /const label = "Part A, Lesson 3";/);
  assert.match(relabeled.code_exercise_config.file.starter_source, /Keep "Part A, Lesson 3"/);
  assert.match(relabeled.code_exercise_config.reference_solution, /Solution ref Part A, Lesson 3/);
  assert.equal(relabeled.code_exercise_config.hints[0], "Matches Part A, Lesson 2");
});

test("import-local preserves verified legacy caption_evidence without language field", () => {
  withTempDir((dir) => {
    fs.mkdirSync(path.join(dir, "lessons"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "brief.json"),
      JSON.stringify({
        slug: "legacy-caption-demo",
        language: "en",
        title: "Legacy Caption Check",
        topic: "Check subtitles",
        audience: "Developers",
        level: "beginner",
      }),
    );
    fs.writeFileSync(
      path.join(dir, "research.json"),
      JSON.stringify({
        videos: [
          {
            video_id: "dQw4w9WgXcQ",
            title: "Demo | Ch",
            channel: "Ch",
            segments: [{ start_seconds: 10, end_seconds: 70, description: "Clip" }],
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(dir, "curriculum.json"),
      JSON.stringify({
        outcomes: [{ outcome_id: "O1", text: "Understand" }],
        modules: [{ module_id: "M1", title: "Basics", description: "Intro", lessons: [{ lesson_id: "L1-1", title: "Clip", type: "video" }] }],
      }),
    );
    fs.writeFileSync(
      path.join(dir, "final_assignment.json"),
      JSON.stringify({ title: "Final", description: "Desc", instructions: "Inst", fields: [{ id: "n", label: "Notes", type: "textarea", required: true }] }),
    );
    fs.writeFileSync(
      path.join(dir, "lessons", "L1-1.json"),
      JSON.stringify({
        lesson_id: "L1-1",
        title: "Clip",
        short_description: "Watch clip.",
        summary: "Clip shows request flow.",
        resources: [],
        article: null,
        video: {
          video_id: "dQw4w9WgXcQ",
          youtube_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
          start_seconds: 10,
          end_seconds: 70,
          caption_evidence: { track: "manual", start_seconds: 10, end_seconds: 70, cue_count: 8, cue_text_sha256: "deadbeef", excerpt: "hi" },
          description_markdown: "## Key points\n\nFollow the verified video clip from start to end.",
        },
        quiz: null,
        code: null,
        practice: null,
      }),
    );
    recordFixtureProvenance(dir);
    const importScript = path.join(REPO_ROOT, ".claude/skills/course-author/scripts/import-local.ts");
    const run = spawnSync("deno", ["run", "-A", "--no-config", importScript, dir, "--dry-run"], {
      encoding: "utf8",
      cwd: REPO_ROOT,
    });
    assert.equal(run.status, 0, run.stdout + "\n" + run.stderr);
    assert.match(run.stdout, /"has_subtitle":\s*true/);
    assert.match(run.stdout, /"subtitle_locales":\s*\["en"\]/);
  });
});

test("import-local filters target locales via brief.target_locales, --no-locales, and --locales=", () => {
  withTempDir((dir) => {
    fs.mkdirSync(path.join(dir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(dir, "locales", "vi", "lessons"), { recursive: true });
    fs.mkdirSync(path.join(dir, "locales", "ja", "lessons"), { recursive: true });

    const writeFixtures = (targetLocales) => {
      const brief = {
        slug: "import-filter-demo",
        language: "en",
        ...(targetLocales !== undefined ? { target_locales: targetLocales } : {}),
        title: "Import Filter Demo",
        topic: "Test locale filtering",
        audience: "Developers",
        level: "beginner",
      };
      fs.writeFileSync(path.join(dir, "brief.json"), JSON.stringify(brief));
    };

    writeFixtures([]);
    fs.writeFileSync(
      path.join(dir, "curriculum.json"),
      JSON.stringify({
        outcomes: [{ outcome_id: "O1", text: "Understand filtering" }],
        modules: [{ module_id: "M1", title: "Basics", description: "Intro", lessons: [{ lesson_id: "L1-1", title: "Intro", type: "article" }] }],
      }),
    );
    fs.writeFileSync(
      path.join(dir, "final_assignment.json"),
      JSON.stringify({ title: "Final", description: "Desc", instructions: "Inst", fields: [{ id: "n", label: "Notes", type: "textarea", required: true }] }),
    );
    fs.writeFileSync(
      path.join(dir, "lessons", "L1-1.json"),
      JSON.stringify({
        lesson_id: "L1-1",
        title: "Intro",
        short_description: "Learn filtering.",
        summary: "Filter cleanly.",
        resources: [],
        article: { description_markdown: "## Filtering\n\nUnderstand how locale filters behave during import.", diagrams: [] },
        video: null,
        quiz: null,
        code: null,
        practice: null,
      }),
    );
    for (const loc of ["vi", "ja"]) {
      fs.writeFileSync(
        path.join(dir, "locales", loc, "course.json"),
        JSON.stringify({
          locale: loc,
          course: {
            title: loc === "vi" ? "Lọc ngôn ngữ" : "ロケール絞り込み",
            short_description: loc === "vi" ? "Kiểm tra lọc ngôn ngữ." : "ロケールの絞り込みを確認します。",
            description: loc === "vi" ? "Hướng dẫn chọn lọc ngôn ngữ khi nhập." : "インポート時のロケール選択を確認します。",
            learning_outcomes: [loc === "vi" ? "Hiểu lọc" : "仕組みを理解する"],
            final_assignment_title: loc === "vi" ? "Cuối khóa" : "最終課題",
            final_assignment_description: loc === "vi" ? "Mô tả" : "課題の説明です。",
            final_assignment_instructions: loc === "vi" ? "Hướng dẫn" : "手順に沿って提出してください。",
          },
          sections: [{ module_id: "M1", title: loc === "vi" ? "Cơ bản" : "基礎", description: loc === "vi" ? "Mở đầu" : "導入モジュールです。" }],
        }),
      );
      fs.writeFileSync(
        path.join(dir, "locales", loc, "lessons", "L1-1.json"),
        JSON.stringify({
          lesson_id: "L1-1",
          locale: loc,
          title: loc === "vi" ? "Giới thiệu" : "概要",
          short_description: loc === "vi" ? "Học cách lọc." : "動作を確認します。",
          summary: loc === "vi" ? "Lọc gọn gàng." : "必要な言語のみを取り込みます。",
          resources: [],
          article: {
            description_markdown: loc === "vi" ? "## Lọc ngôn ngữ\n\nHiểu cơ chế chọn đúng ngôn ngữ khi nhập." : "## ロケール選択\n\nインポート時に対象言語のみを選択する仕組みを確認します。",
            diagrams: [],
          },
          video: null,
          quiz: null,
          code: null,
          practice: null,
        }),
      );
    }

    recordFixtureProvenance(dir);
    const importScript = path.join(REPO_ROOT, ".claude/skills/course-author/scripts/import-local.ts");
    const runImp = (extraArgs) =>
      spawnSync("deno", ["run", "-A", "--no-config", importScript, dir, "--dry-run", ...extraArgs], {
        encoding: "utf8",
        cwd: REPO_ROOT,
      });

    // 1. brief.target_locales = [] -> skips vi and ja folders
    const rEmpty = runImp([]);
    assert.equal(rEmpty.status, 0, rEmpty.stdout + rEmpty.stderr);
    assert.match(rEmpty.stdout, /"imported_locales":\s*\[\]/);
    assert.match(rEmpty.stdout, /"supported_locales":\s*\[\s*"en"\s*\]/);

    // 1b. brief.target_locales = ["vi"] -> imports vi and skips ja folder
    writeFixtures(["vi"]);
    const rSubset = runImp([]);
    assert.equal(rSubset.status, 0, rSubset.stdout + rSubset.stderr);
    assert.match(rSubset.stdout, /"imported_locales":\s*\[\s*"vi"\s*\]/);
    assert.match(rSubset.stdout, /"supported_locales":\s*\[\s*"en",\s*"vi"\s*\]/);

    // 2. --locales=vi overrides brief.target_locales=[] and imports only vi
    writeFixtures([]);
    const rVi = runImp(["--locales=vi"]);
    assert.equal(rVi.status, 0, rVi.stdout + rVi.stderr);
    assert.match(rVi.stdout, /"imported_locales":\s*\[\s*"vi"\s*\]/);

    // 3. brief omitted + --no-locales -> still imports canonical only
    writeFixtures(undefined);
    const rNoLoc = runImp(["--no-locales"]);
    assert.equal(rNoLoc.status, 0, rNoLoc.stdout + rNoLoc.stderr);
    assert.match(rNoLoc.stdout, /"imported_locales":\s*\[\]/);

    // 4. Fail closed on missing requested locale dir, empty --locales=, or conflicting --no-locales
    assert.notEqual(runImp(["--locales=es"]).status, 0);
    assert.notEqual(runImp(["--locales="]).status, 0);
    assert.notEqual(runImp(["--no-locales", "--locales=vi"]).status, 0);
  });
});
