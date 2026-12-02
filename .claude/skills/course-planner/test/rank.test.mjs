// .claude/skills/course-planner/test/rank.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { rankShortlist, formatShortlistTable } from "../scripts/rank.mjs";

function writeNewMap(dir, slug, { kind = "ecosystem", entry = "Solana", status = "approved", phases = null, legacy = false } = {}) {
  const pathsDir = path.join(dir, ".course-plan", "paths");
  fs.mkdirSync(pathsDir, { recursive: true });
  if (legacy) {
    fs.writeFileSync(
      path.join(pathsDir, `${slug}.json`),
      JSON.stringify({
        slug,
        kind,
        entry,
        title: `Legacy ${slug}`,
        goal: "Old",
        status,
        sources: [{ url: "https://example.com", quote: "Legacy quote", observed_on: "2026-11-20" }],
        nodes: [{ id: "n1", title: "N1", layer: "foundation" }],
      }),
    );
    return;
  }

  const defaultPhases = phases || [
    {
      id: "phase-1",
      title: "Giai đoạn 1",
      goal: "Hoàn thành phần 1",
      topics: [
        {
          id: `${slug}-t1`,
          title: "Topic 1",
          mark: "essential",
          mental_model: "Mechanism",
          app_use: ["Use in app"],
          pitfalls: ["Pitfall"],
          sources: ["https://example.com/1"],
          required_tools: ["solana", "cargo"],
        },
      ],
    },
    {
      id: "phase-2",
      title: "Giai đoạn 2",
      goal: "Hoàn thành phần 2",
      topics: [
        {
          id: `${slug}-t2`,
          title: "Topic 2",
          mark: "essential",
          mental_model: "Mechanism 2",
          app_use: ["Use 2"],
          pitfalls: ["Pitfall 2"],
          sources: ["https://example.com/2"],
          required_tools: ["anchor"],
        },
      ],
    },
  ];

  fs.writeFileSync(
    path.join(pathsDir, `${slug}.json`),
    JSON.stringify({
      slug,
      kind,
      entry,
      title: `Map ${slug}`,
      goal: `Goal ${slug}`,
      status,
      sources: [{ url: "https://example.com", quote: "Valid reference quote for map", observed_on: "2026-11-23" }],
      phases: defaultPhases,
    }),
  );
}

test("rank: T5b - map legacy hoặc draft không eligible; sắp xếp eligible -> priority -> thứ tự focus.paths", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rank-t5b-"));
  try {
    writeNewMap(tmp, "map-a", { kind: "role", entry: "Backend", status: "approved" });
    writeNewMap(tmp, "map-b", { kind: "ecosystem", entry: "Solana", status: "approved" });
    writeNewMap(tmp, "map-draft", { kind: "skill", entry: "Redis", status: "draft" });
    writeNewMap(tmp, "map-legacy", { kind: "ecosystem", entry: "Ethereum", legacy: true });

    const backlog = {
      focus: { paths: ["map-draft", "map-a", "map-b", "map-legacy"] },
      proposals: [
        { slug: "prop-a", map: "map-a", title: "Khóa A", status: "open", added_on: "2026-11-23", decided_on: null, reject_reason: null, produced_phases: [] },
        { slug: "prop-b", map: "map-b", title: "Khóa B", status: "open", priority: 1, added_on: "2026-11-23", decided_on: null, reject_reason: null, produced_phases: ["phase-1"] },
        { slug: "prop-draft", map: "map-draft", title: "Khóa Draft", status: "open", priority: 0, added_on: "2026-11-23", decided_on: null, reject_reason: null, produced_phases: [] },
        { slug: "prop-legacy", map: "map-legacy", title: "Khóa Legacy", status: "chosen", decided_on: "2026-11-23", reject_reason: null, produced_phases: [] },
      ],
    };

    const res = rankShortlist(backlog, null, { repoRoot: tmp, toolChecker: () => true });
    assert.strictEqual(res.total, 4);
    assert.strictEqual(res.eligible_count, 2);

    // map-b (priority 1) đứng trước map-a (không có priority), dù map-a đứng trước trong focus.paths
    assert.strictEqual(res.rows[0].slug, "prop-b");
    assert.strictEqual(res.rows[0].rank, 1);
    assert.strictEqual(res.rows[0].phases_done, 1);
    assert.strictEqual(res.rows[0].phases_total, 2);
    assert.deepEqual(res.rows[0].next_phase, { id: "phase-2", title: "Giai đoạn 2" });

    assert.strictEqual(res.rows[1].slug, "prop-a");
    assert.strictEqual(res.rows[1].rank, 2);
    assert.deepEqual(res.rows[1].next_phase, { id: "phase-1", title: "Giai đoạn 1" });

    // Không eligible xếp sau, rank = null
    assert.strictEqual(res.rows[2].eligible, false);
    assert.strictEqual(res.rows[2].rank, null);
    assert.strictEqual(res.rows[3].eligible, false);
    assert.strictEqual(res.rows[3].rank, null);
    assert.ok(res.rows.find((r) => r.slug === "prop-legacy").ineligible_reasons.some((s) => s.includes("legacy")));
    assert.ok(res.rows.find((r) => r.slug === "prop-draft").ineligible_reasons.some((s) => s.includes("draft")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("rank: T5b - khi đều không đặt priority thì ưu tiên đúng thứ tự focus.paths; tool thiếu chỉ cảnh báo không chặn eligible", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rank-order-"));
  try {
    writeNewMap(tmp, "first-focus");
    writeNewMap(tmp, "second-focus");
    writeNewMap(tmp, "missing-prop-map");

    const backlog = {
      focus: { paths: ["first-focus", "second-focus", "missing-prop-map"] },
      proposals: [
        { slug: "a-second", map: "second-focus", title: "Second", status: "open", added_on: "2026-11-23", produced_phases: [] },
        { slug: "z-first", map: "first-focus", title: "First | Pipe\nLine2", status: "open", added_on: "2026-11-23", produced_phases: [] },
      ],
    };

    const res = rankShortlist(backlog, null, {
      repoRoot: tmp,
      toolChecker: (tool) => tool !== "solana" && tool !== "yt-dlp",
    });

    assert.strictEqual(res.rows[0].slug, "z-first");
    assert.strictEqual(res.rows[0].rank, 1);
    assert.strictEqual(res.rows[0].eligible, true);
    assert.deepEqual(res.rows[0].missing_tools, ["solana"]);
    assert.ok(res.envWarnings.some((w) => w.includes("yt-dlp")));

    // Gợi ý map focus chưa có proposal
    assert.ok(res.missingProposalSuggestions.some((s) => s.includes("plan-update.mjs propose missing-prop-map")));

    const md = formatShortlistTable(res);
    assert.ok(md.includes("| Rank | Slug | Map | Kind | Phase | Phase kế tiếp | Priority | Tool thiếu | Cảnh báo |"));
    assert.ok(md.includes("plan-update.mjs propose missing-prop-map"));
    const dataLines = md.split("\n").filter((l) => l.startsWith("| 1 |") || l.startsWith("| 2 |"));
    assert.strictEqual(dataLines.length, 2, "Mỗi hàng bảng đúng 1 dòng Markdown");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("rank: T5b - formatShortlistTable giải thích rõ khi không có hàng eligible", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rank-empty-"));
  try {
    writeNewMap(tmp, "only-map", { legacy: true });
    const backlog = {
      focus: { paths: ["only-map"] },
      proposals: [
        { slug: "old", status: "open", path_nodes: { path: "only-map", nodes: ["n1"] } },
      ],
    };
    const res = rankShortlist(backlog, null, { repoRoot: tmp, toolChecker: () => true });
    assert.strictEqual(res.eligible_count, 0);
    const md = formatShortlistTable(res);
    assert.ok(md.includes("Không có hàng eligible"));
    assert.ok(md.includes("Đề xuất định dạng cũ"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("rank: V-01 - không gợi ý propose cho map đã có proposal không-legacy, không-rejected; vẫn gợi ý khi chỉ có legacy hoặc rejected", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rank-suggest-"));
  try {
    writeNewMap(tmp, "map-new-produced");
    writeNewMap(tmp, "map-new-open");
    writeNewMap(tmp, "map-legacy-only");
    writeNewMap(tmp, "map-rejected-only");

    const backlog = {
      focus: { paths: ["map-new-produced", "map-new-open", "map-legacy-only", "map-rejected-only"] },
      proposals: [
        { slug: "p-produced", map: "map-new-produced", title: "Produced", status: "produced", added_on: "2026-11-23", produced_phases: ["p1"] },
        { slug: "p-open", map: "map-new-open", title: "Open", status: "open", added_on: "2026-11-23", produced_phases: [] },
        { slug: "p-legacy", status: "produced", path_nodes: { path: "map-legacy-only", nodes: ["n1"] } },
        { slug: "p-hybrid-legacy", map: "map-legacy-only", path_nodes: { path: "map-legacy-only", nodes: ["n1"] }, status: "open" },
        { slug: "p-rejected", map: "map-rejected-only", title: "Rej", status: "rejected", added_on: "2026-11-23", produced_phases: [] },
      ],
    };

    const res = rankShortlist(backlog, null, { repoRoot: tmp, toolChecker: () => true });
    const joined = res.missingProposalSuggestions.join("\n");
    assert.ok(!joined.includes("propose map-new-produced"));
    assert.ok(!joined.includes("propose map-new-open"));
    assert.ok(joined.includes("propose map-legacy-only"));
    assert.ok(joined.includes("propose map-rejected-only"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("rank: map missing/legacy/draft không gợi ý lệnh propose chạy bị lỗi", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rank-non-approved-"));
  try {
    writeNewMap(tmp, "map-legacy", { legacy: true });
    writeNewMap(tmp, "map-draft", { status: "draft" });
    writeNewMap(tmp, "map-approved");
    const backlog = {
      focus: { paths: ["map-missing", "map-legacy", "map-draft", "map-approved"] },
      proposals: [],
    };
    const res = rankShortlist(backlog, null, { repoRoot: tmp, toolChecker: () => true });
    const joined = res.missingProposalSuggestions.join("\n");
    assert.ok(!joined.includes("propose map-missing"));
    assert.ok(!joined.includes("propose map-legacy"));
    assert.ok(!joined.includes("propose map-draft"));
    assert.ok(joined.includes("01-path"));
    assert.ok(joined.includes("propose map-approved"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("rank: ưu tiên mềm đẩy map chưa có khóa Prod lên trước map đã có khóa publish nhưng vẫn giữ eligible, và priority vẫn thắng", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rank-soft-coverage-"));
  try {
    writeNewMap(tmp, "solana", { kind: "ecosystem", entry: "Solana" });
    writeNewMap(tmp, "ethereum", { kind: "ecosystem", entry: "Ethereum" });
    writeNewMap(tmp, "rust", { kind: "skill", entry: "Rust" });
    writeNewMap(tmp, "ai-engineer", { kind: "role", entry: "AI Engineer" });

    const catalog = {
      courses: [
        { slug: "solana-bootcamp", state: "in_catalog", lessons_published: 21, lessons_total: 205 },
        { slug: "solidity-developer", state: "in_catalog", lessons_published: 37, lessons_total: 37 },
        { slug: "rust-survival-kit", state: "in_catalog", lessons_published: 0, lessons_total: 0 },
      ],
    };

    const backlog = {
      focus: {
        paths: [
          { path: "solana", kind: "ecosystem", entry: "Solana" },
          { path: "ethereum", kind: "ecosystem", entry: "Ethereum" },
          { path: "rust", kind: "skill", entry: "Rust" },
          { path: "ai-engineer", kind: "role", entry: "AI Engineer" },
        ],
      },
      proposals: [
        { slug: "solana", map: "solana", title: "Solana", status: "open", added_on: "2026-12-02", produced_phases: [] },
        { slug: "ethereum", map: "ethereum", title: "Ethereum", status: "open", added_on: "2026-12-02", produced_phases: [] },
        { slug: "rust", map: "rust", title: "Rust", status: "open", added_on: "2026-12-02", produced_phases: [] },
        { slug: "ai-engineer", map: "ai-engineer", title: "AI Engineer", status: "open", added_on: "2026-12-02", produced_phases: [] },
      ],
    };

    const res = rankShortlist(backlog, catalog, { repoRoot: tmp, toolChecker: () => true });
    // rust (0 pub -> coi là chưa phủ) và ai-engineer (0 khóa) đứng trước solana/ethereum (đều có khóa pub)
    assert.deepEqual(
      res.rows.map((r) => r.slug),
      ["rust", "ai-engineer", "solana", "ethereum"],
    );
    assert.strictEqual(res.eligible_count, 4);
    assert.strictEqual(res.rows[0].has_related_published, false);
    assert.strictEqual(res.rows[2].has_related_published, true);
    assert.ok(res.rows[2].warnings.some((w) => w.includes("Catalog đã có khóa liên quan: solana-bootcamp (21 pub)")));
    assert.ok(res.rows[3].warnings.some((w) => w.includes("solidity-developer (37 pub)")));

    // Khi Human đặt priority=1 cho solana, priority vẫn thắng soft coverage
    backlog.proposals[0].priority = 1;
    const resPrio = rankShortlist(backlog, catalog, { repoRoot: tmp, toolChecker: () => true });
    assert.strictEqual(resPrio.rows[0].slug, "solana");
    assert.strictEqual(resPrio.rows[0].rank, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
