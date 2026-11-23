// .claude/skills/course-planner/test/parallel.test.mjs
// Kiểm chứng chạy song song nhiều app: khóa liên tiến trình, cập nhật backlog không mất ghi,
// đánh số decision không trùng, gate khóa tiên quyết phải produced, cấp tài nguyên không trùng.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { acquireLock, lockDir, withLock } from "../scripts/lock.mjs";
import { decideNext } from "../scripts/next.mjs";
import { setProposalStatus, proposeMap, markPhaseDone } from "../scripts/plan-update.mjs";
import { allocate, release } from "../../course-author/scripts/resources.mjs";

const scriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../scripts");
const authorScriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../course-author/scripts");
const url = (p) => pathToFileURL(p).href;

function tmpRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "parallel-test-"));
  fs.mkdirSync(path.join(dir, ".course-plan", "paths"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".course-plan", "evaluations"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".course-plan", "catalog.json"), JSON.stringify({ courses: [] }));
  return dir;
}

// Chạy n tiến trình node cùng lúc, mỗi tiến trình chạy đoạn code `body` (ESM); chờ tất cả xong.
function runParallel(n, body) {
  return Promise.all(
    Array.from({ length: n }, (_, k) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", body.replaceAll("__K__", String(k))], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let err = "";
        child.stderr.on("data", (d) => (err += d));
        child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`tiến trình ${k} lỗi ${code}: ${err}`))));
      }),
    ),
  );
}

test("lock: 4 tiến trình cùng tăng một bộ đếm 25 lần, không mất lần nào", async () => {
  const dir = tmpRepo();
  try {
    const counter = path.join(dir, "counter.txt");
    fs.writeFileSync(counter, "0");
    await runParallel(4, `
      import fs from "node:fs";
      import { lockDir, withLock } from "${url(path.join(scriptsDir, "lock.mjs"))}";
      for (let i = 0; i < 25; i++) {
        withLock(lockDir(${JSON.stringify(dir)}, "plan"), () => {
          const v = Number(fs.readFileSync(${JSON.stringify(counter)}, "utf8"));
          fs.writeFileSync(${JSON.stringify(counter)}, String(v + 1));
        });
      }
    `);
    assert.equal(fs.readFileSync(counter, "utf8"), "100");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("lock: khóa quá hạn được gỡ, khóa còn hạn làm bên sau hết thời gian chờ", () => {
  const dir = tmpRepo();
  try {
    const ld = lockDir(dir, "plan");
    const releaseHeld = acquireLock(ld);
    assert.throws(() => acquireLock(ld, { timeoutMs: 200, pollMs: 20 }), /Hết thời gian chờ khóa/);
    // giả lập tiến trình giữ khóa đã chết từ lâu
    const old = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(ld, old, old);
    const releaseNew = acquireLock(ld, { timeoutMs: 1000, staleMs: 60_000 });
    releaseNew();
    assert.equal(fs.existsSync(ld), false);
    releaseHeld(); // gỡ lần hai không lỗi
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("plan-update: 4 app đổi status 4 đề xuất khác nhau cùng lúc, không mất cập nhật", async () => {
  const dir = tmpRepo();
  try {
    const proposals = Array.from({ length: 4 }, (_, k) => ({ slug: `c${k}`, title: `C${k}`, status: "open" }));
    fs.writeFileSync(path.join(dir, ".course-plan", "backlog.json"), JSON.stringify({ focus: null, proposals }));
    await runParallel(4, `
      import { setProposalStatus } from "${url(path.join(scriptsDir, "plan-update.mjs"))}";
      for (let i = 0; i < 10; i++) setProposalStatus(${JSON.stringify(dir)}, "c__K__", i % 2 ? "chosen" : "open");
      setProposalStatus(${JSON.stringify(dir)}, "c__K__", "produced");
    `);
    const after = JSON.parse(fs.readFileSync(path.join(dir, ".course-plan", "backlog.json"), "utf8"));
    assert.deepEqual(after.proposals.map((p) => p.status), ["produced", "produced", "produced", "produced"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("plan-update: rejected cần lý do; propose và phase-done kiểm tra đầy đủ edge cases", () => {
  const dir = tmpRepo();
  try {
    fs.writeFileSync(
      path.join(dir, ".course-plan", "backlog.json"),
      JSON.stringify({ focus: null, proposals: [] }),
    );
    fs.writeFileSync(
      path.join(dir, ".course-plan", "paths", "m.json"),
      JSON.stringify({
        slug: "m",
        status: "approved",
        phases: [
          { id: "p1", title: "Phase 1" },
          { id: "p2", title: "Phase 2" },
        ],
      }),
    );

    // 1. propose map không tồn tại -> lỗi
    assert.throws(() => proposeMap(dir, "missing-map"), /Không tìm thấy file map/);

    // 2. propose map hợp lệ -> open, produced_phases: []
    const created = proposeMap(dir, "m", { date: "2026-11-23" });
    assert.equal(created.slug, "m");
    assert.equal(created.map, "m");
    assert.equal(created.status, "open");
    assert.deepEqual(created.produced_phases, []);

    // 3. map đã có proposal không-rejected -> lỗi
    assert.throws(() => proposeMap(dir, "m"), /đã có đề xuất ở trạng thái "open"/);

    // 4. rejected cần lý do -> cho phép propose lại sau khi rejected
    assert.throws(() => setProposalStatus(dir, "m", "rejected"), /cần --reason/);
    assert.throws(() => setProposalStatus(dir, "khong-co", "produced"), /không có đề xuất/);
    setProposalStatus(dir, "m", "rejected", { reason: "Tạm hoãn" });

    const recreated = proposeMap(dir, "m", { slug: "m-v2", title: "Map M v2", date: "2026-11-23" });
    assert.equal(recreated.slug, "m-v2");
    assert.equal(recreated.status, "open");
    setProposalStatus(dir, "m-v2", "chosen");

    // 5. phase-done sai thứ tự hoặc phase không tồn tại -> lỗi, không ghi
    assert.throws(() => markPhaseDone(dir, "m-v2", "p2"), /Phase kế tiếp.*là "p1"/);
    assert.throws(() => markPhaseDone(dir, "m-v2", "ghost"), /không tồn tại/);

    // 6. phase-done đúng thứ tự: p1 -> still chosen; p2 (cuối) -> produced
    const afterP1 = markPhaseDone(dir, "m-v2", "p1");
    assert.deepEqual(afterP1.produced_phases, ["p1"]);
    assert.equal(afterP1.status, "chosen");

    const afterP2 = markPhaseDone(dir, "m-v2", "p2", { date: "2026-11-24" });
    assert.deepEqual(afterP2.produced_phases, ["p1", "p2"]);
    assert.equal(afterP2.status, "produced");
    assert.equal(afterP2.decided_on, "2026-11-24");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("plan-update V-01 & V-02: propose bỏ qua proposal legacy produced nhưng chặn proposal mới produced; phase-done chỉ nhận chosen", () => {
  const dir = tmpRepo();
  try {
    fs.writeFileSync(
      path.join(dir, ".course-plan", "paths", "backend.json"),
      JSON.stringify({
        slug: "backend",
        kind: "role",
        entry: "Backend",
        title: "Backend",
        goal: "Build backend",
        status: "approved",
        sources: [{ url: "https://example.com/be", quote: "Valid backend quote", observed_on: "2026-11-23" }],
        phases: [
          {
            id: "p1",
            title: "Phase 1",
            goal: "Hoàn thành p1",
            topics: [
              {
                id: "t1",
                title: "Topic 1",
                mark: "essential",
                mental_model: "Core mechanism",
                app_use: ["Use"],
                pitfalls: ["Trap"],
                sources: ["https://example.com/t1"],
              },
            ],
          },
        ],
      }),
    );

    // 1. Có proposal legacy produced cùng map (path_nodes.path = "backend") -> propose vẫn tạo được proposal open mới
    const backlogPath = path.join(dir, ".course-plan", "backlog.json");
    fs.writeFileSync(
      backlogPath,
      JSON.stringify({
        focus: { paths: ["backend"] },
        proposals: [
          {
            slug: "backend-api-and-data-core",
            status: "produced",
            path_nodes: { path: "backend", nodes: ["http-api", "sql"] },
            added_on: "2026-11-10",
            decided_on: "2026-11-12",
          },
          {
            slug: "legacy-rejected-with-map",
            map: "backend",
            path_nodes: { path: "backend", nodes: ["x"] },
            status: "open",
            added_on: "2026-11-10",
          },
        ],
      }),
    );

    const created = proposeMap(dir, "backend", { date: "2026-11-24" });
    assert.equal(created.slug, "backend");
    assert.equal(created.map, "backend");
    assert.equal(created.status, "open");

    // V-02: phase-done trên proposal open -> lỗi, backlog không đổi
    const rawBeforeOpenErr = fs.readFileSync(backlogPath, "utf8");
    assert.throws(() => markPhaseDone(dir, "backend", "p1"), /trạng thái "chosen"/);
    assert.equal(fs.readFileSync(backlogPath, "utf8"), rawBeforeOpenErr);

    // V-02: phase-done trên proposal rejected -> lỗi, backlog không đổi
    setProposalStatus(dir, "backend", "rejected", { reason: "Tạm dừng" });
    const rawBeforeRejectedErr = fs.readFileSync(backlogPath, "utf8");
    assert.throws(() => markPhaseDone(dir, "backend", "p1"), /trạng thái "chosen"/);
    assert.equal(fs.readFileSync(backlogPath, "utf8"), rawBeforeRejectedErr);

    // V-01: proposal mới rejected -> propose tạo được
    const created2 = proposeMap(dir, "backend", { slug: "backend-v2", date: "2026-11-24" });
    assert.equal(created2.slug, "backend-v2");

    // Chạy hết phase qua chosen -> produced; sau đó propose cùng map -> lỗi
    setProposalStatus(dir, "backend-v2", "chosen");
    const doneAll = markPhaseDone(dir, "backend-v2", "p1", { date: "2026-11-24" });
    assert.equal(doneAll.status, "produced");
    assert.throws(() => proposeMap(dir, "backend"), /đã có đề xuất ở trạng thái "produced"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("next --write: 4 app ghi decision cùng lúc, số file không trùng", async () => {
  const dir = tmpRepo();
  try {
    fs.writeFileSync(path.join(dir, ".course-plan", "backlog.json"), JSON.stringify({ proposals: [] }));
    await runParallel(4, `
      import { saveDecision } from "${url(path.join(scriptsDir, "next.mjs"))}";
      for (let i = 0; i < 5; i++) saveDecision({ app: __K__, i }, ${JSON.stringify(dir)}, "2026-11-18T00:00:00Z");
    `);
    const files = fs.readdirSync(path.join(dir, ".course-plan", "decisions")).sort();
    assert.equal(files.length, 20);
    assert.equal(new Set(files).size, 20);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("plan-update: 4 app cùng gọi propose cho 4 map khác nhau không mất cập nhật; decideNext trả pick hợp lệ", async () => {
  const dir = tmpRepo();
  try {
    fs.writeFileSync(path.join(dir, ".course-plan", "backlog.json"), JSON.stringify({ focus: null, proposals: [] }));
    for (let k = 0; k < 4; k++) {
      fs.writeFileSync(
        path.join(dir, ".course-plan", "paths", `m${k}.json`),
        JSON.stringify({
          slug: `m${k}`,
          kind: "skill",
          entry: "Redis",
          title: `Map ${k}`,
          goal: `Goal ${k}`,
          status: "approved",
          sources: [{ url: "https://example.com", quote: "Valid roadmap source quote", observed_on: "2026-11-23" }],
          phases: [
            {
              id: "p1",
              title: "Phase 1",
              goal: "Hoàn thành p1",
              topics: [
                {
                  id: `t${k}`,
                  title: "Topic",
                  mark: "essential",
                  mental_model: "Core mechanism",
                  app_use: ["Use"],
                  pitfalls: ["Trap"],
                  sources: ["https://example.com/t"],
                },
              ],
            },
          ],
        }),
      );
    }

    await runParallel(4, `
      import { proposeMap } from "${url(path.join(scriptsDir, "plan-update.mjs"))}";
      proposeMap(${JSON.stringify(dir)}, "m__K__", { date: "2026-11-23" });
    `);

    const after = JSON.parse(fs.readFileSync(path.join(dir, ".course-plan", "backlog.json"), "utf8"));
    assert.equal(after.proposals.length, 4);
    assert.deepEqual(after.proposals.map((p) => p.slug).sort(), ["m0", "m1", "m2", "m3"]);

    setProposalStatus(dir, "m0", "chosen");
    fs.writeFileSync(
      path.join(dir, ".course-plan", "evaluations", "m0.json"),
      JSON.stringify({
        slug: "m0",
        catalog: { verdict: "new", basis: "Mới", refs: [] },
        feasibility: { verdict: "feasible", basis: "Đạt" },
        handoff: {
          title: "Khóa 0",
          audience: "Devs",
          level: "beginner",
          promise: "Xây dựng được app",
          final_product: "Repo GitHub kèm notes",
          out_of_scope: [],
        },
      }),
    );
    const dec = decideNext({ repoRoot: dir, onlySlug: "m0" });
    assert.equal(dec.pick?.slug, "m0");
    assert.equal(dec.pick?.next_phase?.id, "p1");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resources: 4 app xin tài nguyên cho 4 khóa cùng lúc, dải cổng và DB tạm không trùng", async () => {
  const dir = tmpRepo();
  try {
    await runParallel(4, `
      import { allocate } from "${url(path.join(authorScriptsDir, "resources.mjs"))}";
      allocate(${JSON.stringify(dir)}, "khoa-__K__");
    `);
    const all = [0, 1, 2, 3].map((k) => allocate(dir, `khoa-${k}`)); // gọi lại: trả đúng cấp phát cũ
    assert.equal(new Set(all.map((r) => r.block)).size, 4);
    assert.equal(new Set(all.map((r) => r.rpc_port)).size, 4);
    assert.equal(new Set(all.map((r) => r.temp_db)).size, 4);
    for (const r of all) assert.ok(r.rpc_port >= 20000 && r.rpc_port < 65535);

    assert.equal(release(dir, "khoa-1"), true);
    assert.equal(release(dir, "khoa-1"), false);
    const reused = allocate(dir, "khoa-moi");
    assert.equal(reused.block, all.find((r) => r.slug === "khoa-1").block);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("withLock: lỗi trong hàm vẫn gỡ khóa", () => {
  const dir = tmpRepo();
  try {
    const ld = lockDir(dir, "plan");
    assert.throws(() => withLock(ld, () => { throw new Error("boom"); }), /boom/);
    assert.equal(fs.existsSync(ld), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
