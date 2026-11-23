// .claude/skills/course-planner/test/evidence-check.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { checkUrls, extractUrlsFromData } from "../scripts/evidence-check.mjs";

test("evidence-check: AC5 - kiểm tra 200 pass, redirect tới 200 pass, 404 và 403 bị báo kèm file và trường", async () => {
  const items = [
    { url: "https://example.com/ok", file: "backlog/bl.json", field: "proposals[0].why_now.urls[0]" },
    { url: "https://example.com/redirect-to-200", file: "backlog/bl.json", field: "proposals[0].alternatives[0].url" },
    { url: "https://example.com/not-found", file: "backlog/bl.json", field: "proposals[1].alternatives[0].url" },
    { url: "https://example.com/forbidden", file: "evaluations/ev.json", field: "sources[0].url" }
  ];

  // Mock fetchFn
  const mockFetch = async (url) => {
    if (url === "https://example.com/ok") {
      return { status: 200, ok: true };
    }
    if (url === "https://example.com/redirect-to-200") {
      // Khi follow redirect và đích đến là 200
      return { status: 200, ok: true };
    }
    if (url === "https://example.com/not-found") {
      return { status: 404, ok: false };
    }
    if (url === "https://example.com/forbidden") {
      return { status: 403, ok: false };
    }
    return { status: 500, ok: false };
  };

  const { results, errors } = await checkUrls(items, { fetchFn: mockFetch });

  assert.strictEqual(results.length, 4);
  assert.strictEqual(errors.length, 2, "Phải bắt đúng 2 lỗi 404 và 403");

  const err404 = errors.find((e) => e.status === 404);
  assert.ok(err404);
  assert.strictEqual(err404.url, "https://example.com/not-found");
  assert.strictEqual(err404.file, "backlog/bl.json");
  assert.strictEqual(err404.field, "proposals[1].alternatives[0].url");

  const err403 = errors.find((e) => e.status === 403);
  assert.ok(err403);
  assert.strictEqual(err403.url, "https://example.com/forbidden");
  assert.strictEqual(err403.file, "evaluations/ev.json");
  assert.strictEqual(err403.field, "sources[0].url");

  // Kiểm tra trường hợp tất cả URL đều 200
  const allOkItems = [
    { url: "https://example.com/ok", file: "f1", field: "fld1" },
    { url: "https://example.com/redirect-to-200", file: "f2", field: "fld2" }
  ];
  const allOkRes = await checkUrls(allOkItems, { fetchFn: mockFetch });
  assert.strictEqual(allOkRes.errors.length, 0, "Toàn bộ 200 phải không có lỗi");
});

test("evidence-check: P-09 - request quá thời gian timeout bị báo lỗi", async () => {
  const hangingFetch = (_url, { signal } = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        resolve({ status: 200, ok: true });
      }, 500);

      if (signal) {
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(signal.reason || new Error("Aborted"));
        });
      }
    });

  const items = [
    { url: "https://example.com/hanging", file: "f.json", field: "field1" }
  ];

  const res = await checkUrls(items, { fetchFn: hangingFetch, timeoutMs: 50 });
  assert.strictEqual(res.errors.length, 1, "Request quá thời gian phải bị báo lỗi");
  assert.match(res.errors[0].error, /Timeout/);
});

test("evidence-check: P-09 - file JSON hỏng báo lỗi và thoát mã khác 0", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-check-corrupt-"));
  try {
    const corruptFile = path.join(tmpDir, "corrupt.json");
    fs.writeFileSync(corruptFile, "{ malformed json: true, ");

    const scriptPath = path.resolve(".claude/skills/course-planner/scripts/evidence-check.mjs");
    const run = spawnSync(process.execPath, [scriptPath, corruptFile], { encoding: "utf8" });

    assert.notStrictEqual(run.status, 0, "File JSON hỏng phải thoát với mã khác 0");
    assert.match(run.stderr || run.stdout, /File JSON hỏng/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("evidence-check: W3 - kiểm tra quote trong trang, khoảng trắng, dấu nháy, direct thiếu quote, trang rỗng JS, inferred", async () => {
  const pageWithQuote = `
    <html>
      <head><title>Test Page</title></head>
      <body>
        <h1>Web3 Security Guidelines</h1>
        <p>Ethereum Developer Roadmap requires “sequential progress” through core smart contract concepts before audit practice.</p>
      </body>
    </html>
  `;

  const emptyJsPage = `
    <html>
      <head><script src="app.js"></script><style>body { color: red; }</style></head>
      <body>
        <noscript>You need to enable JavaScript to run this app.</noscript>
      </body>
    </html>
  `;

  const mockFetch = async (url) => {
    if (url === "https://example.com/has-quote") {
      return { status: 200, ok: true, text: async () => pageWithQuote };
    }
    if (url === "https://example.com/no-quote") {
      return { status: 200, ok: true, text: async () => "<html><body>Different content completely unrelated to the quote</body></html>" };
    }
    if (url === "https://example.com/empty-js") {
      return { status: 200, ok: true, text: async () => emptyJsPage };
    }
    if (url === "https://example.com/inferred-url") {
      return { status: 200, ok: true, text: async () => "<html><body>Any text content for inferred evidence</body></html>" };
    }
    return { status: 404, ok: false, text: async () => "Not found" };
  };

  // 1. Quote có trong trang -> đạt
  const item1 = [
    {
      url: "https://example.com/has-quote",
      file: "sl.json",
      field: "shortlist[0].why_now.urls[0]",
      kind: "direct",
      quote: "Ethereum Developer Roadmap requires “sequential progress” through core smart contract concepts",
    },
  ];
  const res1 = await checkUrls(item1, { fetchFn: mockFetch });
  assert.strictEqual(res1.ok, true, "Quote có trong trang phải đạt");

  // 2. Quote khác nhau chỉ ở khoảng trắng và kiểu dấu nháy (dấu nháy cong vs dấu nháy thẳng, nhiều dấu cách) -> đạt
  const item2 = [
    {
      url: "https://example.com/has-quote",
      file: "sl.json",
      field: "shortlist[0].why_now.urls[0]",
      kind: "direct",
      quote: 'Ethereum  Developer   Roadmap requires "sequential progress"  through core smart contract',
    },
  ];
  const res2 = await checkUrls(item2, { fetchFn: mockFetch });
  assert.strictEqual(res2.ok, true, "Quote khác khoảng trắng và dấu nháy vẫn phải đạt");

  // 3. Quote không có trong trang -> lỗi, nêu file, trường và URL
  const item3 = [
    {
      url: "https://example.com/no-quote",
      file: "sl.json",
      field: "shortlist[0].why_now.urls[0]",
      kind: "direct",
      quote: "Ethereum Developer Roadmap requires sequential progress",
    },
  ];
  const res3 = await checkUrls(item3, { fetchFn: mockFetch });
  assert.strictEqual(res3.ok, false);
  assert.strictEqual(res3.errors.length, 1);
  assert.match(res3.errors[0].error, /Quote không có trong nội dung trang/);
  assert.strictEqual(res3.errors[0].file, "sl.json");
  assert.strictEqual(res3.errors[0].field, "shortlist[0].why_now.urls[0]");

  // 4. direct thiếu quote -> lỗi
  const item4 = [
    {
      url: "https://example.com/has-quote",
      file: "sl.json",
      field: "shortlist[0].why_now.urls[0]",
      kind: "direct",
      quote: "",
    },
  ];
  const res4 = await checkUrls(item4, { fetchFn: mockFetch });
  assert.strictEqual(res4.ok, false);
  assert.match(res4.errors[0].error, /thiếu quote bắt buộc/);

  // 5. Trang rỗng sau khi bỏ thẻ HTML (cần JS) -> báo lỗi riêng
  const item5 = [
    {
      url: "https://example.com/empty-js",
      file: "sl.json",
      field: "shortlist[0].why_now.urls[0]",
      kind: "direct",
      quote: "Some quote",
    },
  ];
  const res5 = await checkUrls(item5, { fetchFn: mockFetch });
  assert.strictEqual(res5.ok, false);
  assert.match(res5.errors[0].error, /yêu cầu JavaScript/);

  // 6. kind: "inferred" không có quote -> đạt
  const item6 = [
    {
      url: "https://example.com/inferred-url",
      file: "sl.json",
      field: "shortlist[0].why_now.urls[0]",
      kind: "inferred",
    },
  ];
  const res6 = await checkUrls(item6, { fetchFn: mockFetch });
  assert.strictEqual(res6.ok, true, "inferred không có quote phải đạt");
});

test("evidence-check: AC-09 - trích xuất URL từ backlog.json chỉ kiểm tra đề xuất open và chosen", () => {
  const backlogData = {
    focus: [],
    proposals: [
      {
        slug: "prop-open",
        status: "open",
        why_now: { kind: "direct", urls: ["https://example.com/open-why"], quote: "Leaderboard of the biggest hacks in DeFi with detailed post-mortems" },
        alternatives: [{ name: "Alt", url: "https://example.com/open-alt", gap: "gap" }],
        criteria: { fills_direction: { met: true, refs: ["https://example.com/open-ref"] } }
      },
      {
        slug: "prop-chosen",
        status: "chosen",
        why_now: { kind: "direct", urls: ["https://example.com/chosen-why"], quote: "Leaderboard of the biggest hacks in DeFi with detailed post-mortems" },
        alternatives: [{ name: "Alt", url: "https://example.com/chosen-alt", gap: "gap" }]
      },
      {
        slug: "prop-rejected",
        status: "rejected",
        why_now: { kind: "direct", urls: ["https://example.com/rejected-why"] },
        alternatives: [{ name: "Alt", url: "https://example.com/rejected-alt", gap: "gap" }]
      },
      {
        slug: "prop-produced",
        status: "produced",
        why_now: { kind: "direct", urls: ["https://example.com/produced-why"] },
        alternatives: [{ name: "Alt", url: "https://example.com/produced-alt", gap: "gap" }]
      }
    ]
  };

  const extracted = extractUrlsFromData(backlogData, "backlog.json");
  const urls = extracted.map((e) => e.url);
  assert.ok(urls.includes("https://example.com/open-why"));
  assert.ok(urls.includes("https://example.com/open-alt"));
  assert.ok(urls.includes("https://example.com/open-ref"));
  assert.ok(urls.includes("https://example.com/chosen-why"));
  assert.ok(urls.includes("https://example.com/chosen-alt"));

  assert.strictEqual(urls.includes("https://example.com/rejected-why"), false, "Không kiểm tra rejected why_now");
  assert.strictEqual(urls.includes("https://example.com/rejected-alt"), false, "Không kiểm tra rejected alternatives");
  assert.strictEqual(urls.includes("https://example.com/produced-why"), false, "Không kiểm tra produced why_now");
  assert.strictEqual(urls.includes("https://example.com/produced-alt"), false, "Không kiểm tra produced alternatives");
});

test("evidence-check: T5a - trích xuất và kiểm tra đủ sources cấp map và phases[].topics[].sources[] (không bắt quote cho topic)", async () => {
  const newMapData = {
    slug: "solana",
    kind: "ecosystem",
    entry: "Solana",
    sources: [
      {
        url: "https://example.com/map-root",
        quote: "Official Solana architecture overview",
        observed_on: "2026-11-23"
      }
    ],
    phases: [
      {
        id: "phase-1",
        title: "Phase 1",
        goal: "Học xong thiết kế được account",
        topics: [
          {
            id: "accounts-model",
            title: "Accounts Model",
            mark: "essential",
            sources: [
              "https://example.com/topic-1",
              "https://example.com/topic-2"
            ]
          },
          {
            id: "pda",
            title: "PDA",
            mark: "optional",
            sources: ["https://example.com/topic-3"]
          }
        ]
      }
    ]
  };

  const extracted = extractUrlsFromData(newMapData, "paths/solana.json");
  assert.strictEqual(extracted.length, 4);
  assert.deepEqual(
    extracted.map((x) => [x.field, x.url]),
    [
      ["sources[0].url", "https://example.com/map-root"],
      ["phases[0].topics[0].sources[0]", "https://example.com/topic-1"],
      ["phases[0].topics[0].sources[1]", "https://example.com/topic-2"],
      ["phases[0].topics[1].sources[0]", "https://example.com/topic-3"],
    ]
  );

  const mockFetch = async (url) => {
    if (url === "https://example.com/topic-2") {
      return { status: 404, ok: false, text: async () => "Not Found" };
    }
    return { status: 200, ok: true, text: async () => "<html><body>Documentation page without quote</body></html>" };
  };

  const checked = await checkUrls(extracted, { fetchFn: mockFetch });
  assert.strictEqual(checked.total, 4);
  assert.strictEqual(checked.passed, 3);
  assert.strictEqual(checked.failed, 1);
  assert.strictEqual(checked.errors[0].url, "https://example.com/topic-2");
  assert.strictEqual(checked.errors[0].field, "phases[0].topics[0].sources[1]");
});
