// .claude/skills/course-planner/test/backlog-lint.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { lintBacklogData, extractProposalEntries } from "../scripts/plan-lint.mjs";

const realDoc = fs.readFileSync(path.resolve("docs/learn/learn-proposal.md"), "utf8");

function makeMap(slug, kind, entry, phases = ["phase-1", "phase-2"]) {
  return {
    slug,
    kind,
    entry,
    title: `Lộ trình ${slug}`,
    goal: `Goal ${slug}`,
    status: "approved",
    sources: [{ url: "https://example.com", quote: "Valid reference quote for map evidence", observed_on: "2026-11-23" }],
    phases: phases.map((pid) => ({
      id: pid,
      title: `Title ${pid}`,
      goal: `Goal ${pid}`,
      topics: [
        {
          id: `${pid}-t1`,
          title: `Topic ${pid}`,
          mark: "essential",
          mental_model: "Core mechanism",
          app_use: ["Build app"],
          pitfalls: ["Common pitfall"],
          sources: ["https://example.com/topic"],
        },
      ],
    })),
  };
}

function makeMaps() {
  return new Map([
    ["solana", makeMap("solana", "ecosystem", "Solana", ["p1", "p2", "p3"])],
    ["ethereum", makeMap("ethereum", "ecosystem", "Ethereum", ["e1", "e2"])],
    ["redis", makeMap("redis", "skill", "Redis", ["r1", "r2"])],
  ]);
}

const mockCatalog = {
  courses: [
    { slug: "existing-published-course", content_state: "complete", state: "in_catalog" },
  ],
};

function makeProposal(overrides = {}) {
  return {
    slug: "solana",
    map: "solana",
    title: "Khóa Solana",
    status: "open",
    added_on: "2026-11-23",
    decided_on: null,
    reject_reason: null,
    produced_phases: [],
    ...overrides,
  };
}

test("backlog-lint: T5b - chấp nhận backlog hợp lệ với proposal theo map và produced_phases đúng thứ tự", () => {
  const mapsBySlug = makeMaps();
  const data = {
    focus: {
      paths: [
        { path: "solana", kind: "ecosystem", entry: "Solana" },
        { path: "ethereum", kind: "ecosystem", entry: "Ethereum" },
      ],
    },
    proposals: [
      makeProposal({ slug: "solana", map: "solana", status: "chosen", decided_on: "2026-11-23", produced_phases: ["p1"] }),
      makeProposal({ slug: "ethereum", map: "ethereum", status: "open", priority: 2 }),
      makeProposal({ slug: "redis-old", map: "redis", status: "rejected", decided_on: "2026-11-20", reject_reason: "Chưa ưu tiên" }),
      makeProposal({ slug: "redis", map: "redis", status: "produced", decided_on: "2026-11-22", produced_phases: ["r1", "r2"] }),
    ],
  };

  const res = lintBacklogData(data, { catalogData: mockCatalog, proposalDocContent: realDoc, mapsBySlug });
  assert.strictEqual(res.ok, true, "Backlog T5b hợp lệ phải pass: " + res.problems.join("; "));
});

test("backlog-lint: T5b - xử lý proposal định dạng cũ (rejected/produced bỏ qua; open/chosen báo lỗi)", () => {
  const mapsBySlug = makeMaps();
  const legacyBase = {
    slug: "legacy-course",
    title: "Khóa cũ",
    path_nodes: { path: "solana", nodes: ["a", "b", "c"] },
    added_on: "2026-11-14",
  };

  // rejected / produced cũ -> bỏ qua không lỗi, và không chiếm chỗ của proposal mới cùng map
  const histRes = lintBacklogData(
    {
      focus: null,
      proposals: [
        { ...legacyBase, slug: "legacy-rej", status: "rejected", decided_on: "2026-11-14", reject_reason: "Bỏ" },
        { ...legacyBase, slug: "legacy-prod", status: "produced", decided_on: "2026-11-15" },
        makeProposal({ slug: "solana", map: "solana", status: "open" }),
      ],
    },
    { catalogData: mockCatalog, proposalDocContent: realDoc, mapsBySlug },
  );
  assert.strictEqual(histRes.ok, true, "Proposal cũ rejected/produced phải được bỏ qua: " + histRes.problems.join("; "));

  // open / chosen cũ -> lỗi rõ ràng
  for (const badStatus of ["open", "chosen"]) {
    const res = lintBacklogData(
      {
        focus: null,
        proposals: [
          { ...legacyBase, status: badStatus, decided_on: badStatus === "chosen" ? "2026-11-14" : null },
        ],
      },
      { catalogData: mockCatalog, proposalDocContent: realDoc, mapsBySlug },
    );
    assert.strictEqual(res.ok, false);
    assert.ok(
      res.problems.some((p) => p.includes("đề xuất định dạng cũ, cần loại hoặc tạo lại theo map")),
      `Status ${badStatus} cũ phải báo lỗi định dạng cũ: ` + res.problems.join("; "),
    );
  }
});

test("backlog-lint: T5b - chặn thiếu file map, 2 proposal không-rejected cùng map, trùng catalog, sai thứ tự produced_phases", () => {
  const mapsBySlug = makeMaps();

  // 1. Map không có file
  let res = lintBacklogData(
    { focus: null, proposals: [makeProposal({ slug: "ghost", map: "ghost-map" })] },
    { catalogData: mockCatalog, proposalDocContent: realDoc, mapsBySlug },
  );
  assert.strictEqual(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes('không tìm thấy file map "ghost-map"')));

  // 2. Hai proposal không-rejected cho cùng một map
  res = lintBacklogData(
    {
      focus: null,
      proposals: [
        makeProposal({ slug: "solana-1", map: "solana", status: "open" }),
        makeProposal({ slug: "solana-2", map: "solana", status: "produced", decided_on: "2026-11-23", produced_phases: ["p1", "p2", "p3"] }),
      ],
    },
    { catalogData: mockCatalog, proposalDocContent: realDoc, mapsBySlug },
  );
  assert.strictEqual(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes('map "solana" đã có đề xuất không-rejected khác')));

  // 3. Slug open trùng catalog -> lỗi
  res = lintBacklogData(
    { focus: null, proposals: [makeProposal({ slug: "existing-published-course", map: "solana", status: "open" })] },
    { catalogData: mockCatalog, proposalDocContent: realDoc, mapsBySlug },
  );
  assert.strictEqual(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes("đã tồn tại trong catalog")));

  // 4. produced_phases nhảy cóc / sai thứ tự -> lỗi
  res = lintBacklogData(
    { focus: null, proposals: [makeProposal({ produced_phases: ["p2"] })] },
    { catalogData: mockCatalog, proposalDocContent: realDoc, mapsBySlug },
  );
  assert.strictEqual(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes('sai thứ tự phase của map "solana"')));

  // 5. produced_phases trùng lặp -> lỗi
  res = lintBacklogData(
    { focus: null, proposals: [makeProposal({ produced_phases: ["p1", "p1"] })] },
    { catalogData: mockCatalog, proposalDocContent: realDoc, mapsBySlug },
  );
  assert.strictEqual(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes("bị lặp lại")));
});

test("backlog-lint: kiểm tra status, dates, duplicate slug, và > 1 chosen", () => {
  const mapsBySlug = makeMaps();

  let res = lintBacklogData(
    { focus: null, proposals: [makeProposal({ status: "in_progress" })] },
    { catalogData: mockCatalog, proposalDocContent: realDoc, mapsBySlug },
  );
  assert.strictEqual(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes('status "in_progress" không hợp lệ')));

  res = lintBacklogData(
    {
      focus: null,
      proposals: [
        makeProposal({ status: "rejected", decided_on: "2026-11-23", reject_reason: null }),
      ],
    },
    { catalogData: mockCatalog, proposalDocContent: realDoc, mapsBySlug },
  );
  assert.strictEqual(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes("bắt buộc có reject_reason")));

  res = lintBacklogData(
    {
      focus: null,
      proposals: [
        makeProposal({ slug: "solana", map: "solana", status: "chosen", decided_on: "2026-11-23" }),
        makeProposal({ slug: "ethereum", map: "ethereum", status: "chosen", decided_on: "2026-11-23" }),
      ],
    },
    { catalogData: mockCatalog, proposalDocContent: realDoc, mapsBySlug },
  );
  assert.strictEqual(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes('Có nhiều hơn 1 đề xuất đang ở status "chosen"')));

  res = lintBacklogData(
    {
      focus: null,
      proposals: [
        makeProposal({ slug: "dup", map: "solana", status: "rejected", decided_on: "2026-11-22", reject_reason: "Bỏ" }),
        makeProposal({ slug: "dup", map: "solana", status: "open" }),
      ],
    },
    { catalogData: mockCatalog, proposalDocContent: realDoc, mapsBySlug },
  );
  assert.strictEqual(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes('slug "dup" bị trùng lặp')));
});

test("backlog-lint: P-07 & V-13 - kiểm tra exact entry trong learn-proposal.md và focus.paths khớp map", () => {
  const entries = extractProposalEntries(realDoc);
  assert.ok(entries.role.has("Smart Contract Developer"));
  assert.ok(entries.role.has("Web3 Security Auditor"));
  assert.ok(entries.skill.has("Redis"));
  assert.ok(entries.ecosystem.has("Solana"));
  assert.strictEqual(entries.role.has("Developer"), false);

  const mapsBySlug = makeMaps();
  const badFocus = {
    focus: { paths: [{ path: "solana", kind: "role", entry: "Developer" }] },
    proposals: [],
  };
  const res = lintBacklogData(badFocus, { catalogData: mockCatalog, proposalDocContent: realDoc, mapsBySlug });
  assert.strictEqual(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes("không tồn tại trong mục")));
  assert.ok(res.problems.some((p) => p.includes("không khớp với focus")));
});

test("backlog-lint: chosen khớp catalog state=in_production thì đạt, còn produced/in_catalog hoặc open vẫn bị chặn", () => {
  const mapsBySlug = makeMaps();
  const catInProd = { courses: [{ slug: "solana", state: "in_production" }] };
  const okChosen = lintBacklogData(
    {
      focus: null,
      proposals: [makeProposal({ slug: "solana", map: "solana", status: "chosen", decided_on: "2026-12-02" })],
    },
    { catalogData: catInProd, proposalDocContent: realDoc, mapsBySlug },
  );
  assert.strictEqual(okChosen.ok, true, okChosen.problems.join("; "));

  const badOpen = lintBacklogData(
    {
      focus: null,
      proposals: [makeProposal({ slug: "solana", map: "solana", status: "open" })],
    },
    { catalogData: catInProd, proposalDocContent: realDoc, mapsBySlug },
  );
  assert.strictEqual(badOpen.ok, false);
  assert.ok(badOpen.problems.some((p) => p.includes("đã tồn tại trong catalog")));

  const badChosenProduced = lintBacklogData(
    {
      focus: null,
      proposals: [makeProposal({ slug: "solana", map: "solana", status: "chosen", decided_on: "2026-12-02" })],
    },
    { catalogData: { courses: [{ slug: "solana", state: "produced" }] }, proposalDocContent: realDoc, mapsBySlug },
  );
  assert.strictEqual(badChosenProduced.ok, false);
  assert.ok(badChosenProduced.problems.some((p) => p.includes("đã tồn tại trong catalog")));
});
