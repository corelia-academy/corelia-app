---
name: course-planner
description: Đánh giá danh mục khóa học từ App MCP hoặc snapshot local, rồi mở đơn khóa học mới (order.json) cho course-author.
---

# Course Planner (Vai 1 — Thin Planner)

Bạn là coordinator của skill `course-planner`. Pipeline sản xuất khóa học tách rõ **2 vai độc lập** để tránh lệch trạng thái giữa các máy và giữa các bước:

- **Vai 1 — Planner (`course-planner`, skill này):** Đọc danh mục mục tiêu (`DEFAULT_FOCUS_PATHS` theo `docs/learn/learn-proposal.md` hoặc `backlog.json` nếu có), đối chiếu với catalog App MCP đã chọn hoặc snapshot local (`.course-plan/catalog-export.json`) và tiến độ cục bộ (`.course-runs/`), trình bảng ưu tiên cho Human chọn 1 khóa rồi mở đơn `.course-runs/<slug>/order.json` qua `pnpm cm start <slug>`. **Planner KHÔNG dựng sẵn skill map hàng loạt cho các khóa chưa được chọn và KHÔNG yêu cầu `.course-plan/backlog.json`.**
- **Vai 2 — Generator (`course-author` + `pnpm cm`):** Tự chứa **100% trạng thái của khóa học trong một thư mục duy nhất `.course-runs/<slug>/`** (`order.json`, `map.json`, `blueprint.json`, `handoff.json`, `phase-state.json`, `brief.json`, `curriculum/`, `lessons/`, `reviews/`, `locales/`). Chỉ khóa nào được Human chọn thì Generator mới dựng Skill Map (Bước 0a, hoặc tái sử dụng ngay bản đã copy từ `.course-plan/paths/<slug>.json`), lập `blueprint.json` + sinh `handoff.json` (Bước 0b–0c), rồi chạy sản xuất từng phase và import.

Skill không ghi cơ sở dữ liệu và không import khóa học lên hệ thống.

---

## Dữ liệu và Hợp đồng

- `.course-plan/catalog-export.json` *(gitignored)*: Snapshot do `export-catalog.mjs` lấy từ DB local. Dùng App MCP của staging hoặc production khi cần catalog đã publish trên môi trường đó.
- `.course-plan/paths/<slug>.json` *(gitignored, tùy chọn)*: Kho Skill Map đã được kiểm chứng và duyệt sẵn ở cục bộ để tái sử dụng nhanh (khi có, `pnpm cm start <slug>` tự copy vào `.course-runs/<slug>/map.json`). Khóa chưa có file ở đây vẫn được chọn bình đẳng — Generator sẽ tự dựng ở Bước 0a.
- `.course-plan/catalog.json` *(tự sinh cục bộ bởi `catalog-snapshot.mjs`, gitignored)*: Bản gộp giữa `catalog-export.json` và `.course-runs/`.
- `.course-runs/<slug>/order.json` *(tạo bởi `pnpm cm start <slug>`, gitignored)*: Đơn đặt hàng gọn nhẹ từ Planner gửi Generator (`slug`, `map`, `kind`, `entry`, `language`, `target_locales`, `scope_note`, `related_prod_courses`).

---

## Trình tự Điều phối (Coordinator Workflow — Vai Planner)

Mỗi phiên Planner chỉ có **2 bước** và dừng đúng **1 lần** để Human chọn khóa.

### Bước 1: Đồng bộ nhận thức & Trình bảng ưu tiên (`pnpm cm plan`)
Khi cần đối chiếu catalog staging hoặc production, chạy `pnpm cm login --app-mcp <url>` và cấp quyền bằng tài khoản admin của môi trường đích. Sau đó chạy `pnpm cm plan --app-mcp <url>` với cùng URL. Lệnh dùng `app_list_course_catalog` và in nguồn cùng thời điểm đọc. Khi cần làm việc từ DB local, dùng các bước dưới đây.

1. *(Chỉ khi DB Supabase local đang chạy và muốn làm mới snapshot từ Postgres)* chạy chỉ đọc:
   ```bash
   node .claude/skills/course-planner/scripts/export-catalog.mjs
   ```
2. Chạy **1 lệnh nhận thức duy nhất** (chạy được ngay trên bản clone mới mà không cần `.course-plan/backlog.json`):
   ```bash
   pnpm cm plan
   ```
   Bảng tự sắp xếp ưu tiên theo thứ tự:
   - Nhóm đang chạy dở (`continue_phase`, `blueprint`, `localize`, `evaluate`) lên đầu.
   - Nhóm chưa bắt đầu và **chưa có khóa publish liên quan trên Prod** (`Related Courses = —`) xếp kế tiếp — **không phạt khóa chưa dựng sẵn Skill Map**.
   - Nhóm đã có khóa publish liên quan trên Prod xếp sau để tránh trùng lặp, nhưng Human vẫn có thể chọn bất cứ lúc nào.
   - Nhóm đã xong (`done`) ở cuối.
3. **Trình Human và DỪNG:**
   - Render trực tiếp bảng trạng thái dạng **Markdown table chuẩn** ngay trong nội dung trả lời cho Human (**tuyệt đối không bọc bảng trong fenced code block** như ```` ```text ```` hay ```` ```markdown ```` để GUI app hiển thị thành bảng).
   - Giữ đủ các dòng/cột cùng cảnh báo (nếu có), nêu ngắn gọn 2–3 gợi ý top (ưu tiên khóa đang chạy dở hoặc khóa khoảng trống chưa có bài publish trên Prod), rồi dừng chờ Human chọn 1 khóa (và tùy chọn ngôn ngữ nếu cần, mặc định `--lang en`, hoặc `--review-vi` nếu chỉ tạo bản review tiếng Việt).

### Bước 2: Mở đơn & Bàn giao sang Generator (`pnpm cm start <slug>`)
Khi Human chốt một khóa `<slug>` (hoặc chủ động nêu một chủ đề cụ thể):
1. Nếu chủ đề đã có khóa đang chạy dở (`continue_phase` / `blueprint` / `localize`): không mở đơn mới — chuyển thẳng sang `course-author` để chạy tiếp khóa đó.
2. Nếu chủ đề đã được phủ hoàn toàn bởi một khóa đã publish trong `catalog-export.json` / `catalog.json`: chỉ rõ khóa/bài đã có và xác nhận với Human trước khi mở đơn.
3. Mở đơn khởi tạo thư mục tự chứa `.course-runs/<slug>/`:
   ```bash
   pnpm cm start <slug>
   ```
   Các cờ tùy chọn khi cần:
   - `--kind <ecosystem|role|skill> --entry "<Tên chuẩn>"`: bắt buộc chỉ khi `<slug>` không nằm trong danh sách chuẩn `DEFAULT_FOCUS_PATHS`.
   - `--lang <en|vi|...> --targets <all|none|vi,ja>`: tùy chỉnh ngôn ngữ gốc và danh sách dịch.
   - `--review-vi`: viết tắt cho `--lang vi --targets none` (chế độ review nội dung tiếng Việt, không dịch đa ngôn ngữ).
   - `--scope "<ghi chú phạm vi>"`: ghi chú phạm vi đặc biệt cho Generator.
   Lệnh tự động tạo `.course-runs/<slug>/order.json`, `.course-runs/<slug>/phase-state.json`, và **tự copy `.course-plan/paths/<slug>.json` sang `.course-runs/<slug>/map.json`** nếu repo đã có sẵn bản map `approved`.
4. **Bàn giao liên tục sang `course-author` (Vai Generator):** Không dừng hỏi thêm; kích hoạt quy trình `course-author` (Bước 0 Blueprint nếu chưa có `handoff.json`, sau đó Bước 1–7 qua `pnpm cm`).

---

## Chạy song song nhiều app / nhiều máy

- Mỗi khóa học tự chứa hoàn toàn trong `.course-runs/<slug>/` và **không ghi vào `.course-plan/backlog.json`**, nên nhiều máy hoặc nhiều app trên cùng repo chạy song song các `slug` khác nhau sẽ không tranh chấp file trạng thái chung.
- Quy ước duy nhất: không giao cùng một `slug` cho hai app cùng lúc; lệnh đụng local DB (`export-catalog.mjs`, `import-local.ts`) vẫn tự khóa bằng `.course-plan/.locks/local-db`.
- Không sửa file skill (`.claude/skills/`) khi có app khác đang chạy khóa; khi commit, chỉ stage đúng file mình thay đổi.

---

## Vai trò tham khảo (dùng bởi Generator Bước 0)

Các role chuẩn dưới `.claude/skills/course-planner/roles/` vẫn được giữ nguyên để Generator gọi ở **Bước 0** (chỉ cho duy nhất khóa đã chọn):
- `roles/01-path.md`: dựng Skill Map `.course-runs/<slug>/map.json` từ tài liệu chính thức (kiểm bằng `plan-lint.mjs` + `evidence-check.mjs`).
- `roles/02-candidate.md`: đối chiếu trùng lặp catalog, thẩm định khả thi và soạn `blueprint.json` (khung `handoff` + `out_of_scope`) trước khi chạy `pnpm cm build-handoff <slug>`.

Khi chạy chế độ 1 model (`hydrogen`), Coordinator Planner dùng effort `medium`; hai role `01-path.md` và `02-candidate.md` (khi Generator gọi ở Bước 0) dùng effort `high`.
