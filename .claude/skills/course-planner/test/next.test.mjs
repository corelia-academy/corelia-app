// .claude/skills/course-planner/test/next.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { decideNext, generateHandoff } from "../scripts/next.mjs";

function makeValidMap(slug = "solana", { status = "approved", kind = "ecosystem", entry = "Solana" } = {}) {
  return {
    slug,
    kind,
    entry,
    title: `Map ${slug}`,
    goal: `Goal ${slug}`,
    status,
    sources: [{ url: "https://solana.com/docs", quote: "Valid reference quote for map", observed_on: "2026-11-23" }],
    phases: [
      {
        id: "phase-1",
        title: "Nền tảng Account",
        goal: "Người học thiết kế account và PDA an toàn",
        topics: [
          {
            id: "accounts-model",
            title: "Mô hình Account",
            mark: "essential",
            mental_model: "Mọi state nằm trong Account thuộc quyền program owner.",
            concepts: ["Account", "Owner"],
            app_use: ["Tách account cho từng user"],
            pitfalls: ["Quên check owner", "Dùng chung trap"],
            sources: ["https://solana.com/docs/core/accounts"],
            required_tools: ["solana"],
          },
          {
            id: "lookup-tables",
            title: "Address Lookup Table",
            mark: "optional",
            mental_model: "LUT nén địa chỉ vào bảng tham chiếu.",
            app_use: ["Gom nhiều pool swap"],
            pitfalls: ["LUT chưa warmup"],
            sources: ["https://solana.com/docs/advanced/lookup-tables"],
          },
        ],
      },
      {
        id: "phase-2",
        title: "Anchor Program",
        goal: "Người học kiểm thử và deploy program Anchor",
        topics: [
          {
            id: "anchor-macros",
            title: "Anchor Validation",
            mark: "essential",
            mental_model: "Anchor kiểm tra ràng buộc account trước khi chạy logic.",
            app_use: ["Viết instruction vault"],
            pitfalls: ["Quên check owner", "Thiếu has_one constraint"],
            sources: ["https://www.anchor-lang.com/docs"],
            overlaps: ["ethereum#evm"],
          },
        ],
      },
    ],
  };
}

function makeValidEvaluation(slug = "solana", overrides = {}) {
  return {
    slug,
    evaluated_on: "2026-11-23",
    catalog_courses: ["solana-bootcamp"],
    compared_published_counts: { "solana-bootcamp": 5 },
    draft_lessons_ignored: 1,
    catalog: { verdict: "new", basis: "Chưa có khóa tương tự", refs: [] },
    feasibility: { verdict: "feasible", basis: "Phù hợp platform.md" },
    handoff: {
      title: "Lập trình Solana Toàn diện",
      audience: "Lập trình viên đã biết Rust cơ bản",
      level: "intermediate",
      promise: "Thiết kế và triển khai được program Anchor xử lý PDA và CPI an toàn",
      final_product: "Repo GitHub chứa program Anchor quỹ chung kèm test và notes",
      differentiation: "Đi từ mô hình state tới bảo mật",
      corelia_hook: "Capstone xét Chứng chỉ Solana Corelia",
      out_of_scope: [{ topic_id: "lookup-tables", reason: "Ngoài phạm vi cốt lõi" }],
    },
    ...overrides,
  };
}

function setupRepo({ mapData = makeValidMap(), proposals = [], evaluation = makeValidEvaluation(), catalogCourses = [{ slug: "solana-bootcamp", state: "in_catalog", lesson_counts: { published: 5 } }] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "next-t5b-"));
  fs.mkdirSync(path.join(dir, ".course-plan", "paths"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".course-plan", "evaluations"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".course-plan", "catalog.json"), JSON.stringify({ courses: catalogCourses }));
  if (mapData) {
    fs.writeFileSync(path.join(dir, ".course-plan", "paths", `${mapData.slug}.json`), JSON.stringify(mapData));
  }
  fs.writeFileSync(path.join(dir, ".course-plan", "backlog.json"), JSON.stringify({ focus: { paths: [mapData?.slug || "solana"] }, proposals }));
  if (evaluation) {
    fs.writeFileSync(path.join(dir, ".course-plan", "evaluations", `${evaluation.slug}.json`), JSON.stringify(evaluation));
  }
  return dir;
}

test("next: T5b - chọn pick { slug, map, next_phase } khi qua đủ 6 Gate; không còn blocked", () => {
  const dir = setupRepo({
    proposals: [{ slug: "solana", map: "solana", title: "Solana", status: "chosen", added_on: "2026-11-23", decided_on: "2026-11-23", produced_phases: [] }],
  });
  try {
    const res = decideNext({ repoRoot: dir, onlySlug: "solana" });
    assert.ok(res.pick, "Candidate hợp lệ phải được pick");
    assert.strictEqual(res.pick.slug, "solana");
    assert.strictEqual(res.pick.map, "solana");
    assert.deepEqual(res.pick.next_phase, { id: "phase-1", title: "Nền tảng Account" });
    assert.strictEqual("blocked" in res, false, "Không còn trường blocked trong output decideNext");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("next: T5b - proposal open / hết phase / thiếu evaluation / essential trong out_of_scope đều không pick", () => {
  // 1. proposal open
  let dir = setupRepo({
    proposals: [{ slug: "solana", map: "solana", status: "open", added_on: "2026-11-23", produced_phases: [] }],
  });
  try {
    const r = decideNext({ repoRoot: dir, onlySlug: "solana" });
    assert.strictEqual(r.pick, null);
    assert.match(r.needs_research[0].reason, /yêu cầu "chosen"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 2. hết phase
  dir = setupRepo({
    proposals: [{ slug: "solana", map: "solana", status: "chosen", added_on: "2026-11-23", decided_on: "2026-11-23", produced_phases: ["phase-1", "phase-2"] }],
  });
  try {
    const r = decideNext({ repoRoot: dir, onlySlug: "solana" });
    assert.strictEqual(r.pick, null);
    assert.match(r.needs_research[0].reason, /hoàn thành mọi phase/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 3. thiếu evaluation
  dir = setupRepo({
    proposals: [{ slug: "solana", map: "solana", status: "chosen", added_on: "2026-11-23", decided_on: "2026-11-23", produced_phases: [] }],
    evaluation: null,
  });
  try {
    const r = decideNext({ repoRoot: dir, onlySlug: "solana" });
    assert.strictEqual(r.pick, null);
    assert.match(r.needs_research[0].reason, /Thiếu file evaluation/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 4. essential topic nằm trong out_of_scope
  const badEval = makeValidEvaluation();
  badEval.handoff.out_of_scope = [{ topic_id: "accounts-model", reason: "Sai" }];
  dir = setupRepo({
    proposals: [{ slug: "solana", map: "solana", status: "chosen", added_on: "2026-11-23", decided_on: "2026-11-23", produced_phases: [] }],
    evaluation: badEval,
  });
  try {
    const r = decideNext({ repoRoot: dir, onlySlug: "solana" });
    assert.strictEqual(r.pick, null);
    assert.match(r.needs_research[0].reason, /essential/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("next: E-04 & AC-04 - giữ nguyên gate phát hiện khóa mới và bài mới publish trong catalog sau đánh giá", () => {
  const dir = setupRepo({
    proposals: [{ slug: "solana", map: "solana", status: "chosen", added_on: "2026-11-23", decided_on: "2026-11-23", produced_phases: [] }],
    catalogCourses: [
      { slug: "solana-bootcamp", state: "in_catalog", lesson_counts: { published: 8 } },
    ],
  });
  try {
    const r = decideNext({ repoRoot: dir, onlySlug: "solana" });
    assert.strictEqual(r.pick, null);
    assert.match(r.needs_research[0].reason, /bài mới publish/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("next: T5b - generateHandoff loại topic out_of_scope, tính đúng trường dẫn xuất và bỏ sạch trường cũ", () => {
  const proposal = { slug: "solana", map: "solana", title: "Solana" };
  const map = makeValidMap("solana");
  const evaluation = makeValidEvaluation("solana");

  const handoff = generateHandoff({ proposal, map, evaluation });

  assert.strictEqual(handoff.slug, "solana");
  assert.strictEqual(handoff.map, "solana");
  assert.strictEqual(handoff.map_kind, "ecosystem");
  assert.strictEqual(handoff.phases.length, 2);
  // Topic lookup-tables nằm trong out_of_scope bị loại khỏi phases[0].topics
  assert.deepEqual(handoff.phases[0].topics.map((t) => t.id), ["accounts-model"]);
  assert.deepEqual(handoff.phases[1].topics.map((t) => t.id), ["anchor-macros"]);
  assert.deepEqual(handoff.out_of_scope, [{ topic_id: "lookup-tables", reason: "Ngoài phạm vi cốt lõi" }]);

  // Trường dẫn xuất: mental_models chỉ lấy essential, misconceptions bỏ trùng, reasoning_outcomes lấy goal từng phase
  assert.deepEqual(handoff.mental_models, [
    "Mọi state nằm trong Account thuộc quyền program owner.",
    "Anchor kiểm tra ràng buộc account trước khi chạy logic.",
  ]);
  assert.deepEqual(handoff.misconceptions, [
    "Quên check owner",
    "Dùng chung trap",
    "Thiếu has_one constraint",
  ]);
  assert.deepEqual(handoff.reasoning_outcomes, [
    "Người học thiết kế account và PDA an toàn",
    "Người học kiểm thử và deploy program Anchor",
  ]);

  // Bảo đảm không còn các trường cũ
  for (const oldKey of ["modules", "path", "topic", "scope_note", "is_foundation", "prerequisite_courses", "coordinator_model"]) {
    assert.strictEqual(oldKey in handoff, false, `handoff không được chứa trường cũ ${oldKey}`);
  }

  // Forward optional language & target_locales when present, validate via lintEvaluationData
  const hWithLang = generateHandoff({
    proposal: { slug: "solana-core", map: "solana" },
    map,
    evaluation: {
      ...evaluation,
      handoff: {
        ...evaluation.handoff,
        language: "vi",
        target_locales: [],
      },
    },
  });
  assert.strictEqual(hWithLang.language, "vi");
  assert.deepStrictEqual(hWithLang.target_locales, []);
});

test("next: generateHandoff chép cover_label của map vào handoff", () => {
  const map = { slug: "backend", kind: "role", cover_label: "BACKEND ENGINEER", phases: [] };
  const handoff = generateHandoff({ proposal: { slug: "backend", map: "backend" }, map, evaluation: {} });
  assert.equal(handoff.cover_label, "BACKEND ENGINEER");
  const noLabel = generateHandoff({ proposal: { slug: "x", map: "x" }, map: { slug: "x", phases: [] }, evaluation: {} });
  assert.equal("cover_label" in noLabel, false);
});
