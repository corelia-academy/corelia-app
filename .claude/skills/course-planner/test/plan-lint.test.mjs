// .claude/skills/course-planner/test/plan-lint.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { lintMapData, lintPlans, updateMapNodeOnProduced, lintEvaluationData } from "../scripts/plan-lint.mjs";

const realDoc = fs.readFileSync(path.resolve("docs/learn/learn-proposal.md"), "utf8");

function getBaseValidEcosystemMap() {
  return {
    slug: "solana",
    kind: "ecosystem",
    entry: "Solana",
    title: "Lộ trình Phát triển trên Hệ sinh thái Solana",
    goal: "Thiết kế account, PDA, CPI và triển khai program hoàn chỉnh trên Solana.",
    status: "approved",
    sources: [
      {
        url: "https://solana.com/docs",
        quote: "Solana documentation provides developers with tools and resources",
        observed_on: "2026-11-23"
      }
    ],
    phases: [
      {
        id: "state-and-accounts",
        title: "Mô hình Account và PDA",
        goal: "Người học tính được chi phí rent, thiết kế state account và phân quyền qua PDA.",
        topics: [
          {
            id: "accounts-model",
            title: "Mô hình Account và Ownership",
            mark: "essential",
            mental_model: "Mọi dữ liệu trên Solana nằm trong Account; chỉ program owner mới được sửa data hoặc trừ lamports.",
            concepts: ["AccountInfo", "Program Owner", "Rent Exemption"],
            app_use: ["Thiết kế schema dữ liệu tách biệt giữa logic và storage"],
            pitfalls: ["Quên kiểm tra owner của account nhận vào dẫn tới giả mạo state"],
            sources: ["https://solana.com/docs/core/accounts"],
            required_tools: ["solana"]
          },
          {
            id: "lookup-tables",
            title: "Address Lookup Table cho giao dịch lớn",
            mark: "optional",
            mental_model: "Lookup table nén địa chỉ 32 byte thành chỉ số 1 byte để nhét nhiều account vào một transaction.",
            app_use: ["Gom nhiều pool swap trong một giao dịch DEX aggregator"],
            pitfalls: ["Dùng lookup table chưa kích hoạt đủ slot làm transaction fail"],
            sources: ["https://solana.com/docs/advanced/lookup-tables"]
          }
        ]
      },
      {
        id: "anchor-core",
        title: "Lập trình Solana Program với Anchor",
        goal: "Người học viết, kiểm thử và triển khai program Anchor an toàn lên devnet.",
        topics: [
          {
            id: "anchor-constraints",
            title: "Anchor Macros và Account Validation",
            mark: "essential",
            mental_model: "Anchor dùng declarative macro để sinh mã kiểm tra signer, owner và seed PDA trước khi vào handler.",
            app_use: ["Xây dựng vault program chuẩn hóa với TypeScript client từ IDL"],
            pitfalls: ["Thiếu kiểm tra has_one hoặc mut constraint dẫn tới rút nhầm account"],
            sources: ["https://www.anchor-lang.com/docs"],
            required_tools: ["anchor", "cargo"]
          }
        ]
      }
    ]
  };
}

function getBaseValidSkillMap() {
  return {
    slug: "redis",
    kind: "skill",
    entry: "Redis",
    title: "Lộ trình Làm chủ Redis",
    goal: "Thiết kế cache, cấu trúc dữ liệu in-memory và vận hành Redis chịu tải cao.",
    status: "approved",
    sources: [
      {
        url: "https://redis.io/docs/latest/",
        quote: "Redis is an in-memory data store used by millions of developers",
        observed_on: "2026-11-23"
      }
    ],
    phases: [
      {
        id: "in-memory-core",
        title: "Cơ chế In-Memory và Cache",
        goal: "Người học chọn đúng kiểu dữ liệu Redis và thiết kế lớp đệm chịu tải mà không gây stampede.",
        topics: [
          {
            id: "cache-aside",
            title: "Chiến lược Cache-Aside và Eviction",
            mark: "essential",
            mental_model: "Cache giảm tải đọc bằng cách trả về bản sao trên RAM nhưng cần TTL jitter và chính sách eviction hợp lý.",
            concepts: ["Cache-aside", "TTL jitter", "LRU/LFU eviction"],
            app_use: ["Giảm latency cho endpoint đọc nhiều và bảo vệ database chính"],
            pitfalls: ["Đặt cùng TTL cố định làm hot key hết hạn đồng loạt gây cache stampede"],
            sources: ["https://redis.io/docs/latest/develop/use/patterns/"],
            required_tools: ["redis-cli"]
          }
        ]
      }
    ]
  };
}

function getBaseValidRoleMap() {
  return {
    slug: "backend-engineer",
    kind: "role",
    entry: "Backend",
    title: "Lộ trình Kỹ sư Backend",
    goal: "Thiết kế API chịu lỗi, tối ưu truy vấn database và vận hành hệ thống backend ổn định.",
    status: "approved",
    sources: [
      {
        url: "https://roadmap.sh/backend",
        quote: "Step by step guide to becoming a modern backend developer in 2026",
        observed_on: "2026-11-23"
      }
    ],
    phases: [
      {
        id: "api-and-storage",
        title: "Thiết kế API và Tối ưu Lưu trữ",
        goal: "Người học xây dựng REST API có idempotency và kết hợp lớp cache an toàn.",
        topics: [
          {
            id: "idempotent-apis",
            title: "Thiết kế REST API Idempotent",
            mark: "essential",
            mental_model: "Khóa idempotency bảo đảm các yêu cầu retry từ mạng không lặp lại hiệu ứng phụ trên state.",
            app_use: ["Xây dựng endpoint thanh toán và xử lý webhook an toàn trước retry"],
            pitfalls: ["Không khóa bản ghi theo idempotency key gây trừ tiền hai lần"],
            sources: ["https://roadmap.sh/backend"],
            required_tools: ["node"],
            overlaps: ["redis#cache-aside"]
          }
        ]
      }
    ]
  };
}

function getLegacyEcosystemMap() {
  return {
    slug: "solana",
    kind: "ecosystem",
    entry: "Solana",
    title: "Lộ trình Solana Legacy",
    goal: "Map định dạng nodes cũ",
    status: "approved",
    sources: [
      {
        url: "https://solana.com/docs",
        quote: "Solana documentation provides developers with tools and resources",
        observed_on: "2026-11-15"
      }
    ],
    nodes: [
      {
        id: "anchor-programs",
        title: "Anchor",
        layer: "core",
        branch: null,
        requires: [],
        ref: null,
        mental_model: "Anchor",
        concepts: ["Macros", "IDL"],
        app_use: ["Build program"],
        pitfalls: ["Thiếu check signer"],
        scope: ["Anchor"],
        course_slug: null,
        coverage: "empty"
      }
    ]
  };
}

test("plan-lint: T5a - chấp nhận map schema mới hợp lệ cho ecosystem, role và skill", () => {
  const ecoRes = lintMapData(getBaseValidEcosystemMap(), { proposalDocContent: realDoc });
  assert.strictEqual(ecoRes.ok, true, "Ecosystem map hợp lệ phải pass: " + ecoRes.problems.join("; "));

  const skillRes = lintMapData(getBaseValidSkillMap(), { proposalDocContent: realDoc });
  assert.strictEqual(skillRes.ok, true, "Skill map hợp lệ phải pass: " + skillRes.problems.join("; "));

  const allMaps = new Map([["redis", getBaseValidSkillMap()]]);
  const roleRes = lintMapData(getBaseValidRoleMap(), { proposalDocContent: realDoc, allMaps });
  assert.strictEqual(roleRes.ok, true, "Role map hợp lệ phải pass: " + roleRes.problems.join("; "));
  assert.strictEqual(roleRes.warnings.length, 0, "overlaps trỏ topic tồn tại không sinh warning");
});

test("plan-lint: T5a - bắt lỗi topic id trùng giữa hai phase, phase thiếu topic essential, thiếu sources/pitfalls/app_use", () => {
  // 1. Topic id trùng giữa hai phase
  let ecoMap = getBaseValidEcosystemMap();
  ecoMap.phases[1].topics[0].id = "accounts-model";
  let res = lintMapData(ecoMap, { proposalDocContent: realDoc });
  assert.strictEqual(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes('topic id "accounts-model" bị trùng lặp')));

  // 2. Phase không có topic essential
  ecoMap = getBaseValidEcosystemMap();
  ecoMap.phases[1].topics[0].mark = "optional";
  res = lintMapData(ecoMap, { proposalDocContent: realDoc });
  assert.strictEqual(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes('ít nhất 1 topic với mark: "essential"')));

  // 3. Topic thiếu sources hoặc pitfalls hoặc app_use
  ecoMap = getBaseValidEcosystemMap();
  ecoMap.phases[0].topics[0].sources = [];
  res = lintMapData(ecoMap, { proposalDocContent: realDoc });
  assert.strictEqual(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes("accounts-model:sources")));

  ecoMap = getBaseValidEcosystemMap();
  ecoMap.phases[0].topics[0].pitfalls = [];
  res = lintMapData(ecoMap, { proposalDocContent: realDoc });
  assert.strictEqual(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes("accounts-model:pitfalls")));

  ecoMap = getBaseValidEcosystemMap();
  ecoMap.phases[0].topics[0].app_use = [];
  res = lintMapData(ecoMap, { proposalDocContent: realDoc });
  assert.strictEqual(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes("accounts-model:app_use")));
});

test("plan-lint: T5a - overlaps sai định dạng -> error; trỏ map/topic không tồn tại -> warning", () => {
  const allMaps = new Map([["redis", getBaseValidSkillMap()]]);

  // 1. Sai định dạng -> error
  let roleMap = getBaseValidRoleMap();
  roleMap.phases[0].topics[0].overlaps = ["redis-without-hash"];
  let res = lintMapData(roleMap, { proposalDocContent: realDoc, allMaps });
  assert.strictEqual(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes('sai định dạng (phải là "<map>#<topic>")')));

  // 2. Trỏ topic không tồn tại khi map đích có file/dữ liệu -> warning, ok: true
  roleMap = getBaseValidRoleMap();
  roleMap.phases[0].topics[0].overlaps = ["redis#missing-topic"];
  res = lintMapData(roleMap, { proposalDocContent: realDoc, allMaps });
  assert.strictEqual(res.ok, true, "overlaps trỏ topic không tồn tại chỉ là warning: " + res.problems.join("; "));
  assert.ok(
    res.warnings.some((w) => w.includes('topic "missing-topic" không tồn tại trong map "redis"')),
    "Phải sinh warning: " + res.warnings.join("; ")
  );

  // 3. Trỏ map không tồn tại -> warning, ok: true
  roleMap = getBaseValidRoleMap();
  roleMap.phases[0].topics[0].overlaps = ["nonexistent-map#some-topic"];
  res = lintMapData(roleMap, { proposalDocContent: realDoc, allMaps });
  assert.strictEqual(res.ok, true, "overlaps trỏ map chưa tồn tại chỉ là warning: " + res.problems.join("; "));
  assert.ok(
    res.warnings.some((w) => w.includes('map "nonexistent-map" chưa tồn tại')),
    "Phải sinh warning: " + res.warnings.join("; ")
  );
});

test("plan-lint: T5a - map legacy trả đúng 1 error và lintPlans quét đủ cả map mới lẫn legacy", () => {
  const legacyMap = getLegacyEcosystemMap();
  // Dù thiếu trường khác hay sai gì bên trong nodes, map legacy chỉ trả duy nhất 1 lỗi legacy
  delete legacyMap.goal;
  const legacyRes = lintMapData(legacyMap, { proposalDocContent: realDoc });
  assert.strictEqual(legacyRes.ok, false);
  assert.strictEqual(legacyRes.problems.length, 1);
  assert.ok(legacyRes.problems[0].includes("map legacy (nodes/layer), cần dựng lại bằng 01-path"));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-lint-mixed-"));
  try {
    const pathsDir = path.join(tmpDir, ".course-plan", "paths");
    fs.mkdirSync(pathsDir, { recursive: true });
    fs.writeFileSync(path.join(pathsDir, "redis.json"), JSON.stringify(getBaseValidSkillMap(), null, 2));
    fs.writeFileSync(path.join(pathsDir, "solana.json"), JSON.stringify(getLegacyEcosystemMap(), null, 2));
    const roleMap = getBaseValidRoleMap();
    // Cho roleMap không đạt title để xác minh lintPlans vẫn kiểm hết các map khác sau khi gặp legacy map
    roleMap.title = "";
    fs.writeFileSync(path.join(pathsDir, "backend-engineer.json"), JSON.stringify(roleMap, null, 2));

    const mixedRes = lintPlans(tmpDir);
    assert.strictEqual(mixedRes.pathsChecked, 3);
    assert.strictEqual(mixedRes.ok, false);
    assert.ok(mixedRes.problems.some((p) => p.includes("solana.json:") && p.includes("map legacy (nodes/layer), cần dựng lại bằng 01-path")));
    assert.ok(mixedRes.problems.some((p) => p.includes("backend-engineer.json:") && p.includes("thiếu title")));
    assert.strictEqual(mixedRes.problems.some((p) => p.includes("redis.json:")), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("plan-lint: V-06 - lintMapData bắt lỗi required_tools là alias/package hoặc sai định dạng", () => {
  let ecoMap = getBaseValidEcosystemMap();
  ecoMap.phases[0].topics[0].required_tools = ["solana-cli", "cargo"];
  let res = lintMapData(ecoMap, { proposalDocContent: realDoc });
  assert.strictEqual(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes('hãy đổi thành "solana"')));

  ecoMap = getBaseValidEcosystemMap();
  ecoMap.phases[0].topics[0].required_tools = ["Rust Toolchain"];
  res = lintMapData(ecoMap, { proposalDocContent: realDoc });
  assert.strictEqual(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes("không hợp lệ")));
});

test("plan-lint: AC-08 - updateMapNodeOnProduced cập nhật đúng course_slug và coverage covered (legacy helper cho T5b)", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "produced-test-"));
  try {
    const pathsDir = path.join(tmpDir, ".course-plan", "paths");
    fs.mkdirSync(pathsDir, { recursive: true });

    const ecoMap = getLegacyEcosystemMap();
    fs.writeFileSync(path.join(pathsDir, "solana.json"), JSON.stringify(ecoMap, null, 2));

    const updated = updateMapNodeOnProduced({
      repoRoot: tmpDir,
      mapSlug: "solana",
      nodeId: "anchor-programs",
      courseSlug: "solana-anchor-course"
    });

    assert.strictEqual(updated.nodes.find((n) => n.id === "anchor-programs").course_slug, "solana-anchor-course");
    assert.strictEqual(updated.nodes.find((n) => n.id === "anchor-programs").coverage, "covered");

    const reloaded = JSON.parse(fs.readFileSync(path.join(pathsDir, "solana.json"), "utf8"));
    const node = reloaded.nodes.find((n) => n.id === "anchor-programs");
    assert.strictEqual(node.course_slug, "solana-anchor-course");
    assert.strictEqual(node.coverage, "covered");

    assert.throws(
      () => updateMapNodeOnProduced({ repoRoot: tmpDir, mapSlug: "solana", nodeId: "invalid-node", courseSlug: "c" }),
      /không tồn tại trong map/
    );
    assert.throws(
      () => updateMapNodeOnProduced({ repoRoot: tmpDir, mapSlug: "invalid-map", nodeId: "n", courseSlug: "c" }),
      /không tồn tại/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("plan-lint: AC-02 - lintEvaluationData bắt buộc nêu bài published cho verdict overlap_warning / update_existing / covered", () => {
  const mockCatalog = {
    courses: [
      {
        slug: "solana-bootcamp",
        published_lessons: [
          { section_title: "Chương 1", title: "PDA Counter", section_order: 1, lesson_order: 1 },
          { section_title: "Chương 2", title: "Voting App", section_order: 2, lesson_order: 1 },
        ],
      },
    ],
  };

  const baseEval = {
    slug: "solana-pda-course",
    catalog: {
      verdict: "overlap_warning",
      basis: "Trùng lặp khái niệm nhưng không nhắc bài cụ thể nào",
      refs: [],
    },
    feasibility: {
      verdict: "feasible",
      basis: "Khả thi theo platform.md",
    },
    handoff: {
      title: "Solana PDA",
      audience: "Devs",
      level: "beginner",
      scope_note: "Phạm vi",
    },
  };

  let res = lintEvaluationData(baseEval, { catalogData: mockCatalog });
  assert.strictEqual(res.ok, false);
  assert.ok(
    res.problems.some((p) => p.includes('bắt buộc nêu ít nhất một tên bài đã publish trong catalog làm căn cứ')),
    "Phải bắt lỗi không nêu bài published: " + res.problems.join("; ")
  );

  baseEval.catalog.basis = "Trùng lặp với bài PDA Counter đã publish trong solana-bootcamp";
  res = lintEvaluationData(baseEval, { catalogData: mockCatalog });
  assert.strictEqual(res.ok, true, "Nêu bài published trong basis phải pass: " + res.problems.join("; "));

  baseEval.catalog.verdict = "new";
  baseEval.catalog.basis = "Khóa hoàn toàn mới, chưa có bài nào dạy";
  res = lintEvaluationData(baseEval, { catalogData: mockCatalog });
  assert.strictEqual(res.ok, true, "Verdict new phải pass");
});
