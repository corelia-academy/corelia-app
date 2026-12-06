import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { appMcpClient, pushCourseBundle } from "./app-mcp.ts";
import { getAppMcpToken, loginAppMcp } from "./app-mcp-login.ts";
import { checkDraftQuality } from "./draft-quality.ts";
import { findExecutable, runCmd } from "./exec.ts";
import {
  DEFAULT_MAX_CYCLES,
  normalizeMaxCycles,
} from "../../.claude/skills/course-author/scripts/course-status-lib.mjs";
import { buildPromptBundle, parseCourseStepKind } from "./context.ts";
import { resolveCourseTargetLocales, runLocalizeCourse, updateCourseLanguages } from "./localize.ts";
import { lintLocalizedCourse } from "../../.claude/skills/course-author/scripts/localize-lint.mjs";
import { recordExternalReview, runCourse, runCourseStep, runLesson } from "./orchestrator.ts";
import {
  buildHandoffFromRun,
  buildPlannerState,
  completeCoursePhase,
  formatPlannerStateTable,
  initCourseRunFromBacklog,
  loadPlanReport,
  loadQueue,
  runQueuedCourses,
  saveQueue,
  startCourseRun,
} from "./planner.ts";
import {
  loadProfile,
  normalizeStepKey,
  parseAgentTarget,
  saveProfile,
} from "./profile.ts";
import { scanAllProviders } from "./providers.ts";
import { inspectCourse, listCourseDirs } from "./state.ts";
import {
  acceptManualArtifacts,
  formatProvenanceProblems,
} from "../../.claude/skills/course-author/scripts/provenance-lib.mjs";
import type { ContextMode, RunOptions } from "./types.ts";
import { verifyLesson } from "./verify.ts";

function findRepoRoot(explicit?: string): string {
  if (explicit) return path.resolve(explicit);
  let cur = path.resolve(process.cwd());
  while (true) {
    if (
      fs.existsSync(path.join(cur, ".course-runs")) ||
      fs.existsSync(path.join(cur, ".course-plan")) ||
      fs.existsSync(path.join(cur, ".claude", "skills", "course-author"))
    ) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return path.resolve(process.cwd());
    cur = parent;
  }
}

function parseGlobalFlags(argv: readonly string[]): {
  repo?: string;
  json: boolean;
  rest: string[];
} {
  let repo: string | undefined;
  let json = false;
  const rest: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--repo" && argv[i + 1]) {
      repo = argv[++i];
    } else if (arg.startsWith("--repo=")) {
      repo = arg.slice("--repo=".length);
    } else if (arg === "--json") {
      json = true;
    } else {
      rest.push(arg);
    }
  }
  return { repo, json, rest };
}

function parseRunOpts(args: readonly string[]): {
  opts: RunOptions;
  limit?: number;
  lint: boolean;
  write: boolean;
  mode: ContextMode;
  positionals: string[];
} {
  const opts: RunOptions = {
    dry_run: false,
    max_cycles: DEFAULT_MAX_CYCLES,
    timeout_secs: 600,
    force: false,
  };
  let limit: number | undefined;
  let lint = false;
  let write = false;
  let mode: ContextMode = "write";
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--dry-run") opts.dry_run = true;
    else if (a === "--force") opts.force = true;
    else if (a === "--lint") lint = true;
    else if (a === "--write") write = true;
    else if (a === "--max-cycles" && args[i + 1]) {
      opts.max_cycles = normalizeMaxCycles(Number(args[++i]));
    } else if (a.startsWith("--max-cycles=")) {
      opts.max_cycles = normalizeMaxCycles(Number(a.slice("--max-cycles=".length)));
    } else if (a === "--timeout" && args[i + 1]) {
      opts.timeout_secs = Number(args[++i]) || 600;
    } else if (a === "--limit" && args[i + 1]) {
      limit = Number(args[++i]) || undefined;
    } else if (a === "--notes") {
      const nextVal = args[i + 1];
      if (!nextVal) throw new Error("Thiếu đường dẫn file sau --notes");
      opts.notes_file = nextVal;
      i += 1;
    } else if (a.startsWith("--notes=")) {
      const val = a.slice("--notes=".length);
      if (!val) throw new Error("Thiếu đường dẫn file sau --notes=");
      opts.notes_file = val;
    } else if (a === "--mode" && args[i + 1]) {
      const m = args[++i].toLowerCase();
      if (m === "write" || m === "review" || m === "patch") mode = m;
      else throw new Error(`Mode không hợp lệ '${m}'. Dùng: write | review | patch`);
    } else {
      positionals.push(a);
    }
  }

  return { opts, limit, lint, write, mode, positionals };
}

function printUsage(): void {
  console.log(
    `Corelia Course Manager (TypeScript CLI)
Cách dùng: pnpm cm [--repo <path>] [--json] <command> ...

[Planner — Đánh giá & Mở đơn khóa học]
  plan [--no-refresh|--app-mcp <url>]     Đối chiếu snapshot local hoặc catalog App MCP của môi trường đã chọn
  start <slug> [--kind K] [--entry E] [--lang L] [--targets T] [--scope S] [--force]
                                         Mở đơn .course-runs/<slug>/order.json (tự tái sử dụng map nếu có)
  rank                                   (Legacy) Xếp hạng proposal trong backlog.json
  queue list|add|remove|clear|init|run   Khởi tạo handoff & chạy hàng đợi đa khóa

[Generator — Blueprint, Sản xuất, Dịch & Đóng phase (tự chứa trong .course-runs/<slug>/)]
  build-handoff <slug>                   Bước 0c: Kiểm định map.json + blueprint.json -> sinh handoff.json
  run-step <slug> <step> [--dry-run]     Chạy Bước 1–4 và 7. Course-review nhận --phase <id> để rà phase đã chốt.
  run-lesson <slug> <id> [--notes ...]   Chạy vòng Write -> Verify -> Review -> Patch (hoặc patch theo --notes)
  run-course <slug> [--limit N]          Chạy lần lượt các bài chưa đạt trong khóa
  record-review <slug> <id> <file> --model M [--tokens N] [--duration-ms N]
                                         Ghi nhận review sinh ngoài cm (lưu vòng, review-lint, run-log)
  accept-manual <slug> (<file...>|--all) --reason R
                                         Human ghi nhận file sửa tay đã duyệt vào provenance.jsonl
  languages <slug> [--primary L] [--targets ..] [--review-vi] Xem / bật-tắt ngôn ngữ khóa học
  localize <slug> [--locales vi,ja,...] [--phase <id>]
                                         Bản địa hóa và review theo module
  phase-done <slug>                      Kiểm 4 gate của phase hiện tại và ghi phase-state.json (+ đồng bộ backlog nếu có)
  export-import <slug> [--locales=vi,ja|--no-locales]
                                         Tạo gói JSON để import bản nháp qua Corelia App MCP
  check-draft <slug>                        Rà gói và báo review/lint/kiểm chứng còn thiếu
  push <slug> --app-mcp <url> [--release|--update-draft <id>]
                                         Nhập draft, cập nhật draft đã có, hoặc phát hành khóa đủ điều kiện
  login --app-mcp <url>                   Đăng nhập App MCP qua trình duyệt
  status [slug] [--lint] [--max-cycles N] Xem trạng thái các khóa trong .course-runs/

[Debug & Cấu hình]
  providers                              Kiểm tra CLI (claude, codex, agy) & LiteLLM
  profile show|init|set [slug] ...       Xem / tạo / đổi routing model & effort
  verify <slug> <lesson_id> [--write]    Kiểm chứng Tầng 1 + lesson-lint (0 token)
  context <slug> <lesson_id> [--mode ..] Đóng gói prompt bundle (write|review|patch)
  localize-lint <slug> [locale]          Kiểm định cấu trúc & văn phong bản địa hóa (0 token)`,
  );
}

async function main(): Promise<void> {
  const { repo, json, rest } = parseGlobalFlags(process.argv.slice(2));
  const cmd = rest[0];
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    printUsage();
    return;
  }

  const repoRoot = findRepoRoot(repo);
  const subArgs = rest.slice(1);

  if (cmd === "login") {
    if (subArgs.length !== 2 || subArgs[0] !== "--app-mcp" || !subArgs[1]) {
      throw new Error("Dùng: pnpm cm login --app-mcp <url>");
    }
    await loginAppMcp(subArgs[1], {
      waiting: () => console.error("Đang mở trình duyệt. Đăng nhập bằng tài khoản admin và bấm Cho phép."),
    });
    console.log("Đã kết nối App MCP. Có thể chạy plan hoặc push với cùng URL.");
    return;
  }

  if (cmd === "push" || cmd === "check-draft") {
    const [slug, flag, endpoint, ...rest] = subArgs;
    const checkOnly = cmd === "check-draft";
    const release = rest.length === 1 && rest[0] === "--release";
    const updateDraftId = rest.length === 2 && rest[0] === "--update-draft" &&
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(rest[1]) ? rest[1].toLowerCase() : undefined;
    if (!slug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ||
        (checkOnly ? subArgs.length !== 1 : flag !== "--app-mcp" || !endpoint || (rest.length > 0 && !release && !updateDraftId))) {
      throw new Error("Dùng: pnpm cm check-draft <slug> hoặc pnpm cm push <slug> --app-mcp <url> [--release|--update-draft <id>]");
    }
    const courseDir = path.join(repoRoot, ".course-runs", slug);
    const brief = JSON.parse(fs.readFileSync(path.join(courseDir, "brief.json"), "utf8"));
    const targetLocales = release ? resolveCourseTargetLocales(brief.language ?? "en", brief) : undefined;
    if (targetLocales?.length) {
      const problems = targetLocales.flatMap((locale) => lintLocalizedCourse(courseDir, { locale }));
      if (problems.length) throw new Error(`Bản dịch chưa đạt:\n${problems.join("\n")}`);
    }
    const deno = findExecutable(process.platform === "win32" ? ["deno.exe", "deno.cmd"] : ["deno"]);
    if (!deno) throw new Error("Cần Deno để đóng gói khóa học");
    const exported = runCmd(deno, ["run", "-A", "--no-config", ".claude/skills/course-author/scripts/import-local.ts",
      courseDir, "--export-bundle", ...(targetLocales
        ? [targetLocales.length ? `--locales=${targetLocales.join(",")}` : "--no-locales"] : [])],
      repoRoot, undefined, 10 * 60_000);
    if (!exported.exitOk) throw new Error(exported.stderr || exported.stdout || "Không thể đóng gói khóa học");
    const bytes = Uint8Array.from(fs.readFileSync(path.join(courseDir, "app-import.json")));
    const receipt = JSON.parse(exported.stdout.trim().split(/\r?\n/).at(-1) ?? "{}");
    if (receipt.sha256 !== createHash("sha256").update(bytes).digest("hex")) {
      throw new Error("Gói import đã thay đổi sau khi export. Hãy chạy lại push.");
    }
    const bundle = JSON.parse(new TextDecoder().decode(bytes));
    if (updateDraftId && bundle.source_id !== updateDraftId) {
      throw new Error("ID draft không khớp với ID nguồn của khóa local.");
    }
    const quality = checkDraftQuality(repoRoot, courseDir, bundle);
    console.log(JSON.stringify(quality));
    if (quality.problems.length) {
      process.exitCode = 1;
      return;
    }
    if (checkOnly) return;
    const token = await getAppMcpToken(endpoint);
    await pushCourseBundle(endpoint, token, bytes, targetLocales, (value) => console.log(JSON.stringify(value)), updateDraftId);
    return;
  }

  if (cmd === "export-import") {
    const [slug, ...flags] = subArgs;
    if (!slug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ||
      flags.length > 1 || flags.some((flag) => !/^--(?:no-locales|locales=[a-zA-Z,-]+)$/.test(flag))) {
      throw new Error("Dùng: pnpm cm export-import <slug> [--locales=vi,ja|--no-locales]");
    }
    const deno = findExecutable(process.platform === "win32" ? ["deno.exe", "deno.cmd"] : ["deno"]);
    if (!deno) throw new Error("Cần Deno để đóng gói khóa học");
    const result = runCmd(deno, [
      "run", "-A", "--no-config", ".claude/skills/course-author/scripts/import-local.ts",
      `.course-runs/${slug}`, "--export-bundle", ...flags,
    ], repoRoot, undefined, 10 * 60_000);
    if (!result.exitOk) throw new Error(result.stderr || result.stdout || "Không thể đóng gói khóa học");
    process.stdout.write(result.stdout);
    return;
  }

  if (cmd === "providers") {
    const { profile } = loadProfile(repoRoot);
    const rep = await scanAllProviders(profile.litellm_url, repoRoot);
    if (json) {
      console.log(JSON.stringify(rep, null, 2));
      return;
    }
    console.log("=== CLI PROVIDERS ===");
    for (const c of rep.cli_providers) {
      console.log(
        `${c.id.padEnd(9)} installed=${c.installed} ver=${c.version ?? "-"} auth=${c.auth_status}`,
      );
      if (c.models.length > 0) console.log(`  models: ${c.models.join(", ")}`);
      if (c.note) console.log(`  note: ${c.note}`);
    }
    console.log(
      `LiteLLM: binary=${rep.litellm.binary_installed} server=${rep.litellm.server_url} reachable=${rep.litellm.server_reachable}`,
    );
    return;
  }

  if (cmd === "status") {
    const parsed = parseRunOpts(subArgs);
    const slug = parsed.positionals[0];
    if (slug) {
      const courseDir = path.join(repoRoot, ".course-runs", slug);
      const rep = inspectCourse(repoRoot, courseDir, parsed.lint, {
        maxCycles: parsed.opts.max_cycles,
      });
      if (json) {
        console.log(JSON.stringify(rep, null, 2));
        return;
      }
      console.log(
        `${rep.slug} | status=${rep.overall_status} | đạt=${rep.summary.đạt}/${rep.summary.total} | cần_sửa=${rep.summary.cần_sửa} | quá_trần=${rep.summary.quá_trần}`,
      );
      if (rep.phase) {
        const p = rep.phase;
        const currLabel = p.current_phase
          ? `${p.current_phase.id} (${p.current_phase.title})`
          : p.all_done
            ? "đã xong mọi phase"
            : "không xác định";
        console.log(
          `  phase=${currLabel} | tiến_độ=${p.phases_done}/${p.phases_total}`,
        );
        if (p.proposal_error) {
          console.log(`  [LỖI PROPOSAL] ${p.proposal_error}`);
        } else if (p.gates) {
          console.log(
            `  gates: curriculum-review=${p.gates.curriculum_review} (${p.gates.curriculum_review_detail}) | lessons=${p.gates.lessons} (${p.gates.lessons_detail}) | course-review=${p.gates.course_review} (${p.gates.course_review_detail})`,
          );
        }
      }
      if (rep.provenance) {
        for (const prob of formatProvenanceProblems(rep.provenance, rep.slug)) {
          console.log(`  [PROVENANCE] ${prob}`);
        }
        for (const m of rep.provenance.manual) {
          console.log(`  [SỬA TAY ĐÃ DUYỆT] ${m.path}: ${m.reason}`);
        }
      }
      for (const l of rep.lessons) {
        console.log(
          `  ${l.lesson_id.padEnd(8)} [${l.lesson_type.padEnd(13)}] ${l.status.padEnd(15)} cycles=${l.cycles} | ${l.next_step}`,
        );
        if (l.review_history_warning) {
          console.log(`           [CẢNH BÁO LỊCH SỬ REVIEW] ${l.review_history_warning}`);
        }
      }
      return;
    }
    const dirs = listCourseDirs(repoRoot);
    const reports = dirs.map((d) =>
      inspectCourse(repoRoot, d, parsed.lint, { maxCycles: parsed.opts.max_cycles }),
    );
    if (json) {
      console.log(JSON.stringify(reports, null, 2));
      return;
    }
    for (const r of reports) {
      console.log(
        `${r.slug.padEnd(36)} ${r.overall_status.padEnd(17)} ${r.summary.đạt}/${r.summary.total} (cần_sửa=${r.summary.cần_sửa}, quá_trần=${r.summary.quá_trần})`,
      );
    }
    return;
  }

  if (cmd === "profile") {
    const action = subArgs[0] ?? "show";
    const tail = subArgs.slice(1);
    if (action === "show") {
      const slug = tail[0];
      const loaded = loadProfile(repoRoot, slug);
      console.log(JSON.stringify(loaded, null, 2));
      return;
    }
    if (action === "init") {
      const slug = tail[0];
      const { profile } = loadProfile(repoRoot, slug);
      const saved = saveProfile(repoRoot, slug, profile, { includeDefaults: true });
      console.log(json ? JSON.stringify({ path: saved, profile }, null, 2) : `Đã ghi ${saved}`);
      return;
    }
    if (action === "set") {
      let slug: string | undefined;
      let coordinator: string | undefined;
      let child: string | undefined;
      let fallback: string | undefined;
      let litellmUrl: string | undefined;
      const steps: Array<[string, string]> = [];

      for (let i = 0; i < tail.length; i++) {
        const t = tail[i];
        if (t === "--coordinator" && tail[i + 1]) coordinator = tail[++i];
        else if (t === "--child" && tail[i + 1]) child = tail[++i];
        else if (t === "--fallback" && tail[i + 1]) fallback = tail[++i];
        else if (t === "--litellm-url" && tail[i + 1]) litellmUrl = tail[++i];
        else if (t === "--step" && tail[i + 1]) {
          const kv = tail[++i];
          const eq = kv.indexOf("=");
          if (eq < 1) throw new Error(`--step phải có dạng <step>=<provider>:<model>[:<effort>]`);
          steps.push([kv.slice(0, eq), kv.slice(eq + 1)]);
        } else if (!t.startsWith("-") && !slug) {
          slug = t;
        }
      }

      const { profile } = loadProfile(repoRoot, slug);
      if (coordinator) profile.coordinator = parseAgentTarget(coordinator);
      if (child) profile.default_child = parseAgentTarget(child);
      if (litellmUrl) profile.litellm_url = litellmUrl;
      if (fallback) {
        if (fallback === "off") {
          if (profile.fallback) profile.fallback.enabled = false;
        } else {
          const ft = parseAgentTarget(fallback);
          profile.fallback = {
            enabled: true,
            provider: ft.provider,
            model: ft.model,
            effort: ft.effort,
            on_rate_limit: true,
          };
        }
      }
      for (const [k, v] of steps) {
        const key = normalizeStepKey(k);
        if (!key) throw new Error(`Step không hợp lệ: ${k} (hỗ trợ brief, research, curriculum, curriculum-review, lesson, lesson:<type>, lesson-patch, lesson-patch:<type>, lesson-review, course-review, localize, localize-glossary, localize-review)`);
        profile.steps[key] = parseAgentTarget(v);
      }

      const saved = saveProfile(repoRoot, slug, profile);
      console.log(json ? JSON.stringify({ path: saved, profile }, null, 2) : `Đã cập nhật ${saved}`);
      return;
    }
    throw new Error(`Action profile không hợp lệ: ${action}`);
  }

  if (cmd === "verify") {
    const parsed = parseRunOpts(subArgs);
    const [slug, lessonId] = parsed.positionals;
    if (!slug || !lessonId) throw new Error("Dùng: verify <slug> <lesson_id> [--write]");
    const rep = verifyLesson(repoRoot, slug, lessonId, parsed.write);
    if (json) {
      console.log(JSON.stringify(rep, null, 2));
      return;
    }
    console.log(
      `=== VERIFY ${rep.lesson_id} (${rep.lesson_type}) -> ${rep.passed ? "PASS" : "FAIL"} ===`,
    );
    for (const c of rep.checks) console.log(`[${c.status}] ${c.id} — ${c.detail}`);
    if (rep.lint_error) console.log(`[lint-error] ${rep.lint_error}`);
    for (const p of rep.lint_problems) console.log(`[lint] ${p}`);
    for (const d of rep.diagram_problems) console.log(`[diagram] ${d}`);
    return;
  }

  if (cmd === "record-review") {
    const usage =
      "Dùng: record-review <slug> <review_id> <file.json> --model <nhãn> [--tokens N] [--duration-ms N]";
    const positionals: string[] = [];
    const meta: { model: string; tokens?: number; duration_ms?: number } = { model: "" };
    for (let i = 0; i < subArgs.length; i++) {
      const a = subArgs[i];
      if (a === "--model") {
        meta.model = subArgs[++i] ?? "";
      } else if (a === "--tokens" || a === "--duration-ms") {
        const raw = subArgs[++i];
        const n = Number(raw);
        if (raw === undefined || !Number.isInteger(n) || n < 0) {
          throw new Error(`${a} cần số nguyên không âm (nhận: ${raw}). ${usage}`);
        }
        if (a === "--tokens") meta.tokens = n;
        else meta.duration_ms = n;
      } else {
        positionals.push(a);
      }
    }
    const [slug, reviewId, file] = positionals;
    if (!slug || !reviewId || !file || !meta.model) throw new Error(usage);
    const data = JSON.parse(fs.readFileSync(path.resolve(file), "utf8")) as unknown;
    const out = recordExternalReview(repoRoot, slug, reviewId, data, meta);
    if (json) {
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    if (out.archived_path) {
      console.log(`Đã lưu bản review ghi ngoài cm trước đó: ${out.archived_path}`);
    }
    console.log(
      `=== RECORD ${out.review_id} (${out.role}) -> vòng ${out.round}, verdict=${out.verdict}, run-log=${out.result} ===`,
    );
    for (const p of out.lint_problems) console.log(`[review-lint] ${p}`);
    return;
  }

  if (cmd === "accept-manual") {
    const usage =
      'Dùng: accept-manual <slug> (<file...> | --all) --reason "<lý do>" (file tính từ .course-runs/<slug>/, ví dụ lessons/L1-1.json)';
    const positionals: string[] = [];
    let reason = "";
    let all = false;
    for (let i = 0; i < subArgs.length; i++) {
      const a = subArgs[i];
      if (a === "--reason") reason = subArgs[++i] ?? "";
      else if (a === "--all") all = true;
      else positionals.push(a);
    }
    const [slug, ...files] = positionals;
    if (!slug || !reason.trim() || all === files.length > 0) throw new Error(usage);
    const courseDir = path.join(repoRoot, ".course-runs", slug);
    if (!fs.existsSync(courseDir)) throw new Error(`Không tìm thấy khóa .course-runs/${slug}`);
    const targets = files.map((f) => {
      const fromCwd = path.resolve(f);
      const rel = path.relative(courseDir, fromCwd);
      return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? fromCwd : path.join(courseDir, f);
    });
    const recorded = acceptManualArtifacts(courseDir, all ? "all" : targets, reason);
    if (json) {
      console.log(JSON.stringify({ slug, recorded, reason: reason.trim() }, null, 2));
      return;
    }
    console.log(`[accept-manual] ${slug}: ghi nhận ${recorded.length} file sửa tay (source=manual).`);
    for (const r of recorded) console.log(`  - ${r}`);
    return;
  }

  if (cmd === "context") {
    const parsed = parseRunOpts(subArgs);
    const [slug, lessonId] = parsed.positionals;
    if (!slug || !lessonId) throw new Error("Dùng: context <slug> <lesson_id> [--mode write|review|patch]");
    const bundle = buildPromptBundle(repoRoot, slug, lessonId, parsed.mode, []);
    if (json) {
      console.log(JSON.stringify(bundle, null, 2));
    } else {
      console.log(`Bundle: ${bundle.bundle_path} (${bundle.chars} chars, mode=${bundle.mode})`);
    }
    return;
  }

  if (cmd === "run-step") {
    const phaseAt = subArgs.indexOf("--phase");
    const reviewPhaseId = phaseAt < 0 ? undefined : subArgs[phaseAt + 1];
    if (phaseAt >= 0 && (!reviewPhaseId || reviewPhaseId.startsWith("-"))) throw new Error("Thiếu mã phase sau --phase");
    const parsed = parseRunOpts(phaseAt < 0 ? subArgs : subArgs.filter((_, index) => index !== phaseAt && index !== phaseAt + 1));
    if (parsed.opts.notes_file) throw new Error("--notes chỉ hỗ trợ cho lệnh run-lesson");
    const [slug, stepRaw] = parsed.positionals;
    if (!slug || !stepRaw) throw new Error("Dùng: run-step <slug> <step> [--dry-run]");
    const step = parseCourseStepKind(stepRaw);
    const out = await runCourseStep(repoRoot, slug, step, parsed.opts, reviewPhaseId);
    if (json) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(
        `=== RUN STEP ${out.step} (${out.slug}) -> ${out.result} (${out.provider}:${out.model}) ===`,
      );
      for (const f of out.written_files) console.log(`  file: ${f}`);
      for (const p of out.lint_problems) console.log(`  [lint] ${p}`);
      if (out.patched_lessons && out.patched_lessons.length > 0) {
        console.log(`  [patched_lessons] ${out.patched_lessons.join(", ")}`);
      }
      if (out.needs_coordinator && out.coordinator_reason) {
        console.log(`  [needs_coordinator] ${out.coordinator_reason}`);
      }
      if (out.next_action) {
        console.log(`  [next_action] ${out.next_action}`);
      }
      if (out.permission_denials && out.permission_denials.length > 0) {
        console.log(`  [permission_denials] ${out.permission_denials.join(", ")}`);
      }
    }
    return;
  }

  if (cmd === "run-lesson") {
    const parsed = parseRunOpts(subArgs);
    const [slug, lessonId] = parsed.positionals;
    if (!slug || !lessonId) {
      throw new Error("Dùng: run-lesson <slug> <lesson_id> [--notes <file>] [--dry-run]");
    }
    const out = await runLesson(repoRoot, slug, lessonId, parsed.opts);
    if (json) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(
        `=== RUN ${out.lesson_id} -> ${out.final_status} (cycles=${out.cycles_used}) ===`,
      );
      for (const t of out.traces) {
        const deniedSuffix =
          t.permission_denials && t.permission_denials.length > 0
            ? ` [permission_denials: ${t.permission_denials.join(", ")}]`
            : "";
        console.log(`[${t.phase}] ${t.provider}:${t.model} -> ${t.result} | ${t.detail}${deniedSuffix}`);
      }
      if (out.coordinator_reason) console.log(`[COORDINATOR] ${out.coordinator_reason}`);
    }
    return;
  }

  if (cmd === "run-course") {
    const parsed = parseRunOpts(subArgs);
    if (parsed.opts.notes_file) throw new Error("--notes chỉ hỗ trợ cho lệnh run-lesson");
    const [slug] = parsed.positionals;
    if (!slug) throw new Error("Dùng: run-course <slug> [--limit N] [--dry-run]");
    const out = await runCourse(repoRoot, slug, parsed.limit, parsed.opts);
    if (json) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(`=== RUN COURSE ${out.slug} processed=${out.processed.length} ===`);
      for (const l of out.processed) {
        const deniedSuffix =
          l.permission_denials && l.permission_denials.length > 0
            ? ` [permission_denials: ${l.permission_denials.join(", ")}]`
            : "";
        console.log(`  ${l.lesson_id}: ${l.final_status} (cycles=${l.cycles_used})${deniedSuffix}`);
      }
      if (out.halted_reason) console.log(`[HALTED] ${out.halted_reason}`);
    }
    return;
  }

  if (cmd === "localize-lint") {
    const parsed = parseRunOpts(subArgs);
    const [slug, locale] = parsed.positionals;
    if (!slug) throw new Error("Dùng: localize-lint <slug> [locale]");
    const courseDir = path.join(repoRoot, ".course-runs", slug);
    const problems = lintLocalizedCourse(courseDir, locale ? { locale } : {});
    if (json) {
      console.log(JSON.stringify({ ok: problems.length === 0, problems }, null, 2));
    } else if (problems.length > 0) {
      for (const p of problems) console.error(p);
    } else {
      console.log(`ok: localize-lint (${slug}${locale ? `, ${locale}` : ""})`);
    }
    if (problems.length > 0) process.exitCode = 1;
    return;
  }

  if (cmd === "localize") {
    let locales: string[] | undefined;
    let moduleId: string | undefined;
    let phaseId: string | undefined;
    let maxReviewRounds = 2;
    let skipReview = false;
    let dryRun = false;
    let force = false;
    let timeoutSecs = 600;
    const positionals: string[] = [];

    for (let i = 0; i < subArgs.length; i++) {
      const a = subArgs[i];
      if (a === "--locales") {
        if (i + 1 >= subArgs.length || subArgs[i + 1].startsWith("-")) {
          throw new Error("Thiếu danh sách locale sau cờ --locales");
        }
        const nextVal = subArgs[++i];
        locales = nextVal ? nextVal.split(",").map((s) => s.trim()).filter(Boolean) : [];
      } else if (a.startsWith("--locales=")) {
        locales = a.slice("--locales=".length).split(",").map((s) => s.trim()).filter(Boolean);
      } else if (a === "--phase") {
        phaseId = subArgs[++i];
        if (!phaseId || phaseId.startsWith("-")) throw new Error("Thiếu mã phase sau --phase");
      } else if (a === "--module") {
        if (i + 1 >= subArgs.length || subArgs[i + 1].startsWith("-")) {
          throw new Error("Thiếu mã module sau cờ --module");
        }
        moduleId = subArgs[++i].trim();
        if (!moduleId) throw new Error("Mã module sau cờ --module không được rỗng");
      } else if (a.startsWith("--module=")) {
        moduleId = a.slice("--module=".length).trim();
        if (!moduleId) throw new Error("Mã module trong --module= không được rỗng");
      } else if (a === "--max-rounds") {
        if (i + 1 >= subArgs.length || subArgs[i + 1].startsWith("-")) {
          throw new Error("Thiếu số nguyên dương sau cờ --max-rounds");
        }
        const parsedRounds = Number(subArgs[++i]);
        if (!Number.isInteger(parsedRounds) || parsedRounds < 1) {
          throw new Error(`Giá trị --max-rounds không hợp lệ (cần số nguyên >= 1)`);
        }
        maxReviewRounds = parsedRounds;
      } else if (a.startsWith("--max-rounds=")) {
        const parsedRounds = Number(a.slice("--max-rounds=".length));
        if (!Number.isInteger(parsedRounds) || parsedRounds < 1) {
          throw new Error(`Giá trị --max-rounds= không hợp lệ (cần số nguyên >= 1)`);
        }
        maxReviewRounds = parsedRounds;
      } else if (a === "--timeout") {
        if (i + 1 >= subArgs.length || subArgs[i + 1].startsWith("-")) {
          throw new Error("Thiếu số giây timeout sau cờ --timeout");
        }
        const parsedTimeout = Number(subArgs[++i]);
        if (!Number.isFinite(parsedTimeout) || parsedTimeout <= 0) {
          throw new Error("Giá trị --timeout phải là số dương");
        }
        timeoutSecs = parsedTimeout;
      } else if (a.startsWith("--timeout=")) {
        const parsedTimeout = Number(a.slice("--timeout=".length));
        if (!Number.isFinite(parsedTimeout) || parsedTimeout <= 0) {
          throw new Error("Giá trị --timeout= phải là số dương");
        }
        timeoutSecs = parsedTimeout;
      } else if (a === "--skip-review") {
        skipReview = true;
      } else if (a === "--dry-run") {
        dryRun = true;
      } else if (a === "--force") {
        force = true;
      } else if (a.startsWith("-")) {
        throw new Error(
          `Cờ không hợp lệ cho lệnh localize: '${a}'. Chỉ hỗ trợ --locales, --module, --phase, --max-rounds, --timeout, --skip-review, --dry-run, --force`,
        );
      } else {
        positionals.push(a);
      }
    }

    if (positionals.length !== 1) {
      throw new Error(
        "Dùng: localize <slug> [--locales vi,ja,...] [--module M1] [--phase <id>] [--max-rounds N] [--timeout S] [--skip-review] [--dry-run] [--force]",
      );
    }
    const [slug] = positionals;
    const out = await runLocalizeCourse(repoRoot, slug, {
      locales,
      moduleId,
      phaseId,
      maxReviewRounds,
      skipReview,
      dryRun,
      force,
      timeoutSecs,
    });
    const failedModules: string[] = [];
    for (const r of out.results) {
      for (const m of r.modules_reviewed) {
        if (m.verdict === "needs_fix") {
          failedModules.push(`${r.locale}/${m.module_id}`);
        }
      }
      for (const err of r.lint_problems) {
        failedModules.push(`${r.locale}: ${err}`);
      }
    }
    if (json) {
      console.log(JSON.stringify(out, null, 2));
    } else if (out.target_locales.length === 0) {
      console.log(
        `=== LOCALIZE ${out.slug} (primary=${out.primary_locale}, không có locale đích nào để dịch${out.dry_run ? " DRY-RUN" : ""}) ===`,
      );
    } else {
      console.log(
        `=== LOCALIZE ${out.slug} (primary=${out.primary_locale} -> [${out.target_locales.join(", ")}]${out.dry_run ? " DRY-RUN" : ""}) ===`,
      );
      for (const r of out.results) {
        console.log(
          `  [${r.locale}] glossary=${r.glossary_status} localized=${r.lessons_localized.length} reused=${r.lessons_reused.length} reviewed_modules=${r.modules_reviewed.length} lint_problems=${r.lint_problems.length}`,
        );
      }
      if (failedModules.length > 0) {
        console.error(`[BLOCKING] Bản địa hóa chưa đạt review/lint: ${failedModules.join(", ")}`);
      }
    }
    if (!out.dry_run && failedModules.length > 0) {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === "languages") {
    let primary: string | undefined;
    let targets: "all" | "none" | string[] | undefined;
    let reviewVi = false;
    const positionals: string[] = [];

    const parseTargetsVal = (raw: string): "all" | "none" | string[] => {
      const trimmed = raw.trim();
      if (!trimmed) throw new Error("Giá trị --targets không được rỗng (dùng all, none hoặc vi,ja,...)");
      const lower = trimmed.toLowerCase();
      if (lower === "all" || lower === "none") return lower;
      const list = trimmed.split(",").map((s) => s.trim()).filter(Boolean);
      if (list.length === 0) throw new Error("Danh sách --targets không hợp lệ");
      return list;
    };

    for (let i = 0; i < subArgs.length; i++) {
      const a = subArgs[i];
      if (a === "--primary") {
        if (i + 1 >= subArgs.length || subArgs[i + 1].startsWith("-")) {
          throw new Error("Thiếu mã locale sau cờ --primary");
        }
        primary = subArgs[++i];
      } else if (a.startsWith("--primary=")) {
        primary = a.slice("--primary=".length);
        if (!primary.trim()) throw new Error("Giá trị --primary= không được rỗng");
      } else if (a === "--targets") {
        if (i + 1 >= subArgs.length || subArgs[i + 1].startsWith("-")) {
          throw new Error("Thiếu giá trị sau cờ --targets (all, none hoặc vi,ja,...)");
        }
        targets = parseTargetsVal(subArgs[++i]);
      } else if (a.startsWith("--targets=")) {
        targets = parseTargetsVal(a.slice("--targets=".length));
      } else if (a === "--review-vi") {
        reviewVi = true;
      } else if (a.startsWith("-")) {
        throw new Error(
          `Cờ không hợp lệ cho lệnh languages: '${a}'. Chỉ hỗ trợ --primary, --targets, --review-vi`,
        );
      } else {
        positionals.push(a);
      }
    }

    if (positionals.length !== 1) {
      throw new Error(
        "Dùng: languages <slug> [--primary <loc>] [--targets <vi,ja|all|none>] [--review-vi]",
      );
    }
    const [slug] = positionals;
    const state = updateCourseLanguages(repoRoot, slug, { primary, targets, reviewVi });
    if (json) {
      console.log(JSON.stringify(state, null, 2));
    } else {
      const cfgLabel =
        state.configured_target_locales === null
          ? "all (mặc định 6 locale)"
          : state.configured_target_locales.length === 0
            ? "none ([])"
            : state.configured_target_locales.join(",");
      console.log(
        `=== LANGUAGES ${state.slug} primary=${state.primary_locale} configured=${cfgLabel} effective=[${state.effective_target_locales.join(", ")}] ===`,
      );
    }
    return;
  }

  if (cmd === "phase-done") {
    const parsed = parseRunOpts(subArgs);
    const [slug] = parsed.positionals;
    if (!slug) throw new Error("Dùng: phase-done <slug>");
    const res = completeCoursePhase(repoRoot, slug, { maxCycles: parsed.opts.max_cycles });
    if (json) {
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
      return;
    }
    if (!res.ok) {
      console.error(`[phase-done] ${res.slug} (phase ${res.phase_id}) chưa đạt các gate:`);
      for (const m of res.missing_gates) {
        console.error(`  - ${m}`);
      }
      process.exitCode = 1;
      return;
    }
    if (res.all_done) {
      console.log(`[phase-done] ${res.slug}: hoàn tất phase "${res.phase_id}" — đã xong mọi phase.`);
    } else {
      console.log(
        `[phase-done] ${res.slug}: hoàn tất phase "${res.phase_id}". Phase kế tiếp: ${res.next_phase!.id} (${res.next_phase!.title})`,
      );
    }
    return;
  }

  if (cmd === "plan") {
    const refreshCatalog = !subArgs.includes("--no-refresh");
    let remoteCatalog;
    if (subArgs[0] === "--app-mcp") {
      if (subArgs.length !== 2 || !subArgs[1]) throw new Error("Dùng: pnpm cm plan --app-mcp <url>");
      const call = appMcpClient(subArgs[1], await getAppMcpToken(subArgs[1]));
      const courses = [];
      let cursor: string | undefined;
      do {
        const batch = await call("app_list_course_catalog", { cursor, limit: 100 });
        courses.push(...batch.courses);
        if (batch.next_cursor && cursor && batch.next_cursor <= cursor) throw new Error("Cursor catalog không tiến");
        cursor = batch.next_cursor ?? undefined;
      } while (cursor);
      remoteCatalog = { courses, source: new URL(subArgs[1]).origin, exported_at: new Date().toISOString() };
      console.error(`Catalog App MCP: ${remoteCatalog.source} (${remoteCatalog.exported_at})`);
    }
    const state = buildPlannerState(repoRoot, { refreshCatalog, remoteCatalog });
    if (json) {
      console.log(JSON.stringify(state, null, 2));
      return;
    }
    console.log(formatPlannerStateTable(state));
    return;
  }

  if (cmd === "start") {
    let kind: string | undefined;
    let entry: string | undefined;
    let mapSlug: string | undefined;
    let language: string | undefined;
    let targets: "all" | "none" | string[] | undefined;
    let scopeNote: string | undefined;
    let force = false;
    const positionals: string[] = [];

    const parseTargetsVal = (raw: string): "all" | "none" | string[] => {
      const trimmed = raw.trim();
      if (!trimmed) throw new Error("Giá trị --targets không được rỗng (dùng all, none hoặc vi,ja,...)");
      const lower = trimmed.toLowerCase();
      if (lower === "all" || lower === "none") return lower;
      const list = trimmed.split(",").map((s) => s.trim()).filter(Boolean);
      if (list.length === 0) throw new Error("Danh sách --targets không hợp lệ");
      return list;
    };

    for (let i = 0; i < subArgs.length; i++) {
      const a = subArgs[i];
      if (a === "--kind" && subArgs[i + 1]) kind = subArgs[++i];
      else if (a.startsWith("--kind=")) kind = a.slice("--kind=".length);
      else if (a === "--entry" && subArgs[i + 1]) entry = subArgs[++i];
      else if (a.startsWith("--entry=")) entry = a.slice("--entry=".length);
      else if (a === "--map" && subArgs[i + 1]) mapSlug = subArgs[++i];
      else if (a.startsWith("--map=")) mapSlug = a.slice("--map=".length);
      else if ((a === "--lang" || a === "--primary") && subArgs[i + 1]) language = subArgs[++i];
      else if (a.startsWith("--lang=")) language = a.slice("--lang=".length);
      else if (a.startsWith("--primary=")) language = a.slice("--primary=".length);
      else if (a === "--targets" && subArgs[i + 1]) targets = parseTargetsVal(subArgs[++i]);
      else if (a.startsWith("--targets=")) targets = parseTargetsVal(a.slice("--targets=".length));
      else if (a === "--review-vi") {
        language = "vi";
        targets = "none";
      } else if (a === "--scope" && subArgs[i + 1]) scopeNote = subArgs[++i];
      else if (a.startsWith("--scope=")) scopeNote = a.slice("--scope=".length);
      else if (a === "--force") force = true;
      else if (a.startsWith("-")) {
        throw new Error(
          `Cờ không hợp lệ cho lệnh start: '${a}'. Chỉ hỗ trợ --kind, --entry, --map, --lang, --targets, --review-vi, --scope, --force`,
        );
      } else {
        positionals.push(a);
      }
    }

    if (positionals.length !== 1) {
      throw new Error(
        "Dùng: start <slug> [--kind <ecosystem|role|skill>] [--entry <Entry>] [--map <map>] [--lang <en|vi>] [--targets <all|none|vi,ja>] [--review-vi] [--scope <note>] [--force]",
      );
    }
    const res = startCourseRun(repoRoot, positionals[0], {
      kind,
      entry,
      map: mapSlug,
      language,
      targets,
      scopeNote,
      force,
    });
    if (json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `[start] Đã mở khóa "${res.slug}" tại ${res.course_dir} (map=${res.map_slug}, reused=${res.map_reused}, lang=${res.order.language})`,
      );
      console.log(`  Tiếp theo: ${res.next_step}`);
    }
    return;
  }

  if (cmd === "build-handoff") {
    const parsed = parseRunOpts(subArgs);
    const [slug] = parsed.positionals;
    if (!slug) throw new Error("Dùng: build-handoff <slug>");
    const res = buildHandoffFromRun(repoRoot, slug);
    if (json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `[build-handoff] Đã sinh ${res.handoff_path} (map=${res.map_slug}, phases=${res.phases_total}, lang=${res.language ?? "default"})`,
      );
    }
    return;
  }

  if (cmd === "rank") {
    const rep = loadPlanReport(repoRoot);
    if (json) {
      console.log(JSON.stringify(rep, null, 2));
      return;
    }
    console.log(
      `Rank: total=${rep.total} eligible=${rep.eligible_count} env_warnings=${rep.env_warnings.length}`,
    );
    for (const w of rep.env_warnings) console.log(`  [WARN] ${w}`);
    for (const r of rep.rows) {
      const rankLabel = r.rank != null ? `#${r.rank}` : "#-";
      const phaseLabel = r.next_phase
        ? `${r.next_phase.id} (${r.phases_done}/${r.phases_total})`
        : `${r.phases_done}/${r.phases_total}`;
      const runState = r.course_run_status ?? "chưa khởi tạo";
      console.log(
        `${rankLabel} [${r.map_slug || "?"}] ${r.slug} | phase=${phaseLabel} | ${runState} | ${r.title}`,
      );
    }
    return;
  }

  if (cmd === "queue") {
    const action = subArgs[0] ?? "list";
    const tail = subArgs.slice(1);
    const rep = fs.existsSync(path.join(repoRoot, ".course-plan", "backlog.json"))
      ? loadPlanReport(repoRoot)
      : undefined;
    const queue = loadQueue(repoRoot, rep);

    if (action === "list") {
      if (json) {
        console.log(JSON.stringify(queue, null, 2));
        return;
      }
      if (queue.items.length === 0) {
        console.log("Queue đang trống.");
        return;
      }
      queue.items.forEach((item, idx) => {
        const row = rep?.rows.find((r) => r.slug === item.slug);
        const mapInfo = row?.map_slug ? `map=${row.map_slug}` : "";
        const phaseInfo = row?.next_phase ? `next=${row.next_phase.id}` : "";
        const extra = [mapInfo, phaseInfo].filter(Boolean).join(", ");
        console.log(
          `${idx + 1}. [${item.enabled ? "ON" : "OFF"}] ${item.slug} (${item.source}${extra ? `; ${extra}` : ""}) — ${item.title}`,
        );
      });
      return;
    }
    if (action === "add") {
      const slug = tail[0];
      if (!slug) throw new Error("Dùng: queue add <slug>");
      if (!queue.items.some((i) => i.slug === slug)) {
        const title = rep?.rows.find((r) => r.slug === slug)?.title ?? slug;
        queue.items.push({ slug, title, source: "cli", enabled: true });
        saveQueue(repoRoot, queue);
      }
      console.log(json ? JSON.stringify(queue, null, 2) : `Đã thêm ${slug} vào queue.`);
      return;
    }
    if (action === "remove") {
      const slug = tail[0];
      if (!slug) throw new Error("Dùng: queue remove <slug>");
      queue.items = queue.items.filter((i) => i.slug !== slug);
      saveQueue(repoRoot, queue);
      console.log(json ? JSON.stringify(queue, null, 2) : `Đã xóa ${slug} khỏi queue.`);
      return;
    }
    if (action === "clear") {
      queue.items = [];
      saveQueue(repoRoot, queue);
      console.log(json ? JSON.stringify(queue, null, 2) : "Đã xóa toàn bộ queue.");
      return;
    }
    if (action === "init") {
      const slug = tail[0];
      if (!slug) throw new Error("Dùng: queue init <slug>");
      const p = initCourseRunFromBacklog(repoRoot, slug);
      console.log(json ? JSON.stringify({ handoff: p }, null, 2) : `Đã tạo ${p}`);
      return;
    }
    if (action === "run") {
      const parsed = parseRunOpts(tail);
      if (parsed.opts.notes_file) throw new Error("--notes chỉ hỗ trợ cho lệnh run-lesson");
      const slugs = queue.items.filter((i) => i.enabled).map((i) => i.slug);
      const summary = await runQueuedCourses(repoRoot, slugs, parsed.limit, parsed.opts);
      if (json) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        for (const r of summary.results) {
          console.log(`[${r.outcome}] ${r.slug}: ${r.detail}`);
        }
        if (summary.halted_reason) console.log(`[HALTED] ${summary.halted_reason}`);
      }
      return;
    }
    throw new Error(`Action queue không hợp lệ: ${action}`);
  }

  throw new Error(`Lệnh không hợp lệ: ${cmd}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
