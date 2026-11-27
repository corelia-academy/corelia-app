// .claude/skills/course-author/scripts/course-status.mjs
// Script đọc trạng thái khóa học dở dang và in bước tiếp theo cho từng lesson.
// Chạy: node course-status.mjs <thư-mục-khóa> [--json] [--no-lint] [--max-cycles <N>]
import path from "node:path";
import { getCourseStatus, getStuckLessons, normalizeMaxCycles } from "./course-status-lib.mjs";

export { getCourseStatus, getStuckLessons };

function parseCliArgs(argv) {
  let isJson = false;
  let runLint = true;
  let maxCycles;
  const positionals = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") {
      isJson = true;
    } else if (a === "--no-lint") {
      runLint = false;
    } else if (a === "--max-cycles" && argv[i + 1]) {
      maxCycles = normalizeMaxCycles(Number(argv[++i]));
    } else if (a.startsWith("--max-cycles=")) {
      maxCycles = normalizeMaxCycles(Number(a.slice("--max-cycles=".length)));
    } else if (!a.startsWith("-")) {
      positionals.push(a);
    }
  }

  return { isJson, runLint, maxCycles, dir: path.resolve(positionals[0] ?? ".") };
}

const { isJson, runLint, maxCycles, dir } = parseCliArgs(process.argv.slice(2));

try {
  const result = getCourseStatus(dir, { runLint, maxCycles });
  const { summary, lessons } = result;

  if (isJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`=== Trạng thái khóa học: ${path.basename(dir)} ===`);
    console.log(`Trạng thái chung: ${result.status} (trần vòng: ${result.max_cycles})`);
    if (result.phase) {
      const p = result.phase;
      const currLabel = p.current_phase
        ? `${p.current_phase.id} (${p.current_phase.title})`
        : p.all_done
          ? "đã xong mọi phase"
          : "không xác định";
      console.log(`Phase: ${currLabel} | Tiến độ: ${p.phases_done}/${p.phases_total}`);
      if (p.proposal_error) console.log(`[LỖI PROPOSAL] ${p.proposal_error}`);
    }
    console.log(
      `Tổng số bài: ${summary.total} | Đạt: ${summary.đạt} | Cần sửa: ${summary.cần_sửa} (Quá trần: ${summary.quá_trần}) | Chờ review: ${summary.chờ_review} | Chờ kiểm chứng: ${summary.chờ_kiểm_chứng} | Chưa viết: ${summary.chưa_viết}`
    );
    console.log(`Review cấp khóa (bước 7): ${summary.course_review}\n`);

    console.log("| Bài   | Trạng thái      | Vòng | Bước tiếp theo |");
    console.log("|:------|:----------------|:----:|:---------------|");
    for (const l of lessons) {
      const cappedLabel = l.capped && l.status !== "quá_trần" ? " [QUÁ TRẦN]" : "";
      console.log(
        `| ${l.lesson_id.padEnd(5)} | ${(l.status + cappedLabel).padEnd(15)} | ${String(l.cycles).padStart(4)} | ${l.next_step} |`
      );
    }
  }
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
