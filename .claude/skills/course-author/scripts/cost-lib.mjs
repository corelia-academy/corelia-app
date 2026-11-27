// Tổng hợp chi phí đo được từ run-log.jsonl theo bước và model.
// Chỉ cộng số liệu thật child báo về (--tokens, --tool-uses, --duration-ms); lượt thiếu số được đếm riêng, không ước lượng.
import { summarizeRunLog } from "./run-log-lib.mjs";

export { summarizeRunLog };

const fmtSeconds = (ms) => `${(ms / 1000).toFixed(1)}s`;

export function renderCostSection(summary) {
  const { rows, totals, open_calls } = summary;
  if (rows.length === 0) return ["- Chưa có lượt child nào kết thúc trong run-log.jsonl."];
  const lines = [
    "| Bước | Role | Model | Lượt | Có số token | Token | Tool call | Thời gian | Chạy lại |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const r of rows) {
    lines.push(`| ${r.step} | ${r.role} | ${r.model} | ${r.calls} | ${r.measured_calls}/${r.calls} | ${r.tokens} | ${r.tool_uses} | ${fmtSeconds(r.duration_ms)} | ${r.retries} |`);
  }
  lines.push(`| **Tổng** | | | ${totals.calls} | ${totals.measured_calls}/${totals.calls} | ${totals.tokens} | ${totals.tool_uses} | ${fmtSeconds(totals.duration_ms)} | ${totals.retries} |`);
  lines.push("");
  lines.push("- Chỉ cộng số liệu child báo về. Lượt thiếu số token không được ước lượng; cột \"Có số token\" cho biết độ phủ của tổng.");
  lines.push("- Không gồm chi phí của coordinator.");
  if (open_calls > 0) lines.push(`- ${open_calls} lượt có \`start\` nhưng chưa có \`end\` (bỏ qua khi cộng).`);
  return lines;
}
