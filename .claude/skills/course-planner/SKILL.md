---
name: course-planner
description: Xác định khóa học nào nên tạo tiếp theo trong Corelia dựa trên skill map (ecosystem/role/skill), bằng chứng thị trường và catalog hiện có. Chạy trước course-author.
---

# Course Planner

Bạn là coordinator của skill `course-planner`. Skill này chạy trước `course-author` để quản lý skill map, đề xuất theo map, kiểm tra gate sẵn sàng và sinh `handoff.json`.

Kết quả phải lặp lại được, giải thích được, tách bạch rõ ràng giữa bằng chứng trực tiếp (`direct`), suy luận (`inferred`) và phần dữ liệu còn thiếu (`missing`).
Mỗi khóa học bao trọn **một skill map tự đủ** (không phụ thuộc cứng khóa khác). Trong mỗi khóa, `phase` là đơn vị sản xuất và checkpoint nội bộ (không hiển thị cho người học); các module/lesson dạy đi từ cơ chế → dùng khi build app → bẫy/bảo mật → code để củng cố.

Skill không ghi cơ sở dữ liệu và không import khóa học lên hệ thống.

---

## Dữ liệu và Hợp đồng

Tất cả dữ liệu được lưu trong thư mục `.course-plan/` ở gốc repo:

- `.course-plan/backlog.json`: Danh sách backlog duy nhất lưu toàn bộ đề xuất khóa học theo map (`slug`, `map`, `title`, `status`: `open|chosen|produced|rejected`, `priority`, `added_on`, `decided_on`, `reject_reason`, `produced_phases`). Chứa trường `focus: { "paths": [...] }` hoặc `null`.
- `.course-plan/paths/<slug>.json`: Bản đồ kỹ năng (Skill Map) cho một khóa học trọn vẹn thuộc một trong 3 loại `ecosystem`, `role`, `skill`, tổ chức theo `phases[]` (đơn vị sản xuất, gồm các `topics[]` `essential`/`optional`). Do role `01-path.md` dựng từ tài liệu chính thức, coordinator tự động kiểm tra và chuyển sang `status: "approved"` khi đạt kiểm tra.
- `.course-plan/catalog.json`: Bản chụp catalog hiện có (sinh bởi `scripts/catalog-snapshot.mjs`, không sửa tay).
- `.course-plan/evaluations/<slug>.json`: Đánh giá chi tiết từng ứng viên khóa học (do role `02-candidate.md` lập).
- `.course-plan/decisions/<YYYY-MM-DD>-<n>.json`: Nhật ký quyết định của từng phiên chạy `scripts/next.mjs`.

---

## Trình tự Điều phối (Coordinator Workflow — Vai Planner)

Pipeline tách thành 2 vai: **Planner** (`course-planner`, nhận thức & chốt `handoff.json`) và **Generator** (`course-author`, sản xuất nội dung & xuất bản). Coordinator thực hiện tuần tự các bước sau. Mỗi lần chạy dừng đúng một lần: Human chọn một dòng trong bảng trạng thái. Sau đó coordinator tự động thực hiện liên tục các bước tiếp theo mà không dừng giữa chừng khi có handoff.

### Bước 1: Đồng bộ DB và Lấy Bảng Nhận thức Duy nhất (`pnpm cm plan`)
1. *(Khi local DB đang chạy và cần làm mới export từ Postgres)* chạy chỉ đọc:
```bash
node .claude/skills/course-planner/scripts/export-catalog.mjs
```
2. Chạy **1 lệnh nhận thức tổng hợp** (tự động chụp lại `catalog.json`, lint toàn bộ map & backlog, ghép tiến độ phase/locale trong `.course-runs/` và khóa đã publish trong DB theo từng mục `focus.paths`):
```bash
pnpm cm plan
```
Agent **không cần** gọi rời từng script `catalog-snapshot.mjs` → `plan-lint.mjs` → `rank.mjs`; đọc trực tiếp cột `Map Status`, `Related DB Courses`, `Next Action` từ `pnpm cm plan`.

### Bước 2: Dựng Skill Map còn thiếu / legacy (khi `Next Action` là `build_map` hoặc `fix_map`)
1. Đọc danh sách các map ở trạng thái `missing`, `legacy`, `draft` hoặc `invalid` từ `pnpm cm plan` (tối đa **3 map mỗi lần chạy** theo thứ tự `focus.paths`):
   - Chạy role `roles/01-path.md` để nghiên cứu tài liệu chính thức/roadmap và dựng `.course-plan/paths/<map-slug>.json` theo schema `phases[]` → `topics[]` (ban đầu ở `status: "draft"`).
   - Chạy kiểm tra tự động:
     1. `node .claude/skills/course-planner/scripts/plan-lint.mjs .course-plan/paths/<map-slug>.json`
     2. `node .claude/skills/course-planner/scripts/evidence-check.mjs .course-plan/paths/<map-slug>.json`
   - Nếu cả hai đạt: Coordinator tự đặt `status: "approved"`. Nếu fail sau 2 lần sửa: giữ `draft` và báo lỗi.
2. Các map đã `approved` và đạt `plan-lint.mjs` được tái sử dụng.

### Bước 3: Tạo Proposal & Trình bảng chọn cho Human
Khi Human chỉ định một khóa cụ thể (slug): đi thẳng Bước 4 với dòng đó (`next.mjs --only <slug>`); không chạm các đề xuất `open`/`chosen` khác.

Khi Human chưa chỉ định khóa:
1. Nếu `pnpm cm plan` đã có đề xuất `status === "chosen"` (`evaluate` / `continue_phase`): tiếp tục với đề xuất đó, không chọn mới.
2. Với mỗi map có `Next Action === "propose"` (đã `approved` nhưng chưa có đề xuất), tạo đề xuất `open` bằng script:
   ```bash
   node .claude/skills/course-planner/scripts/plan-update.mjs propose <map>
   ```
3. Chạy lại `pnpm cm plan` (hoặc `node .claude/skills/course-planner/scripts/rank.mjs .course-plan/backlog.json --table` khi cần bảng xếp hạng ưu tiên) để trình Human.
4. **Trình Human và DỪNG:** Render trực tiếp bảng trạng thái dạng Markdown chuẩn ngay trong nội dung trả lời cho Human (tuyệt đối không bọc bảng trong fenced code block như text/markdown để GUI app hiển thị thành bảng), giữ đủ mọi dòng/cột kèm cảnh báo môi trường (nếu có), rồi dừng chờ Human chọn một đề xuất.

### Bước 4: Tiếp nhận Lựa chọn của Human
Sau khi Human chốt lựa chọn:
1. Coordinator cập nhật `.course-plan/backlog.json` qua `node .claude/skills/course-planner/scripts/plan-update.mjs`:
   - Dòng Human chọn: `plan-update.mjs status <slug> chosen`
   - Dòng Human loại kèm lý do: `plan-update.mjs status <slug> rejected --reason "<lý do>"`
   - Các dòng Human không nhắc tới giữ nguyên trạng thái.

### Bước 5: Đánh giá Candidate (`roles/02-candidate.md`)
Gọi role `roles/02-candidate.md` tạo/cập nhật `.course-plan/evaluations/<slug>.json`:
- Thẩm định `catalog` (`verdict`, `compared_published_counts`, `draft_lessons_ignored`), `feasibility`, `evidence`, `catalog_courses`.
- Chuẩn bị `handoff` gồm `title`, `language` *(tùy chọn: `"en"` mặc định sản xuất hoặc `"vi"` nếu review tiếng Việt)*, `target_locales` *(tùy chọn: `[]` khi tắt dịch)*, `audience`, `level`, `promise`, `final_product`, `differentiation`, `corelia_hook`, `out_of_scope` (chỉ được phép đưa topic `optional`).
- Chạy `node .claude/skills/course-planner/scripts/plan-lint.mjs .course-plan/evaluations/<slug>.json` và `node .claude/skills/course-planner/scripts/evidence-check.mjs .course-plan/evaluations/<slug>.json`. Nếu lỗi, role sửa tối đa 2 lần.

### Bước 6: Tính toán Quyết định (`next.mjs --only <slug>`)
Chạy script quyết định:
```bash
node .claude/skills/course-planner/scripts/next.mjs --write --only <slug>
```
Script kiểm tra 6 Gate:
1. Proposal tồn tại và có `status === "chosen"`.
2. Map tồn tại, `status === "approved"` và đạt `lintMapData`.
3. Còn phase chưa sản xuất (`produced_phases.length < map.phases.length`).
4. Evaluation tồn tại, đạt `lintEvaluationData`, `catalog.verdict === "new"`, và không bị hết hạn bởi khóa mới/bài mới publish trong catalog.
5. `feasibility.verdict` khác `"not_feasible"`.
6. `handoff` của evaluation đủ `title`, `audience`, `level`, `promise`, `final_product` và `out_of_scope` chỉ trỏ topic `optional`.

Xử lý kết quả:
- Nếu `pick` khác `<slug>` hoặc `null`: chạy lại `roles/02-candidate.md` một lần nếu lỗi ở evaluation; nếu vẫn không được pick thì DỪNG, ghi lý do vào `.course-runs/<slug>/run-report.md`, không ghi handoff.
- Nếu `pick.slug === <slug>`: tiếp tục Bước 7 (`pick` trả `{ slug, map, next_phase }`).

### Bước 7: Sinh `handoff.json`, Chạy Course Author và Đánh dấu Phase Xong
1. Sinh file `.course-runs/<slug>/handoff.json` qua lệnh `pnpm cm queue init <slug>` (lệnh này gọi `generateHandoff` trong `scripts/next.mjs`).
2. Kích hoạt `course-author` (chạy qua `pnpm cm`) để sản xuất khóa học.
3. **Sau mỗi phase sản xuất xong:** chốt tiến độ phase vào backlog qua:
   ```bash
   pnpm cm phase-done <slug>
   ```
   Lệnh kiểm đủ 3 gate của phase hiện tại rồi gọi `markPhaseDone` (đúng thứ tự `map.phases[]`); khi xong phase cuối, tự đặt `status: "produced"` và `decided_on`. Sau khi `cm phase-done` thành công, import phase vừa chốt vào Supabase local:
   ```bash
   deno run -A --no-config .claude/skills/course-author/scripts/import-local.ts .course-runs/<slug>
   ```
4. Sau khi `course-author` hoàn tất hoặc dừng, ghi báo cáo `.course-runs/<slug>/run-report.md`. Nếu khóa bị loại hẳn sau review, cập nhật `plan-update.mjs status <slug> rejected --reason "<lý do>"`.

---

## Xử lý khi User Đưa Chủ đề Cụ thể

Khi người dùng chủ động đưa vào một chủ đề hoặc tên khóa, coordinator đối chiếu với catalog và skill map hiện có, rồi xử lý theo một trong các trường hợp:

1. **Khớp với một map `approved` hiện có:**
   Dùng `plan-update.mjs propose <map>` (nếu chưa có đề xuất), cho user chọn/chốt rồi đánh giá qua `02-candidate.md` và `next.mjs`.
2. **Chưa có map phù hợp:**
   Dựng map mới theo `roles/01-path.md` (`phases[]` → `topics[]`), chạy `plan-lint.mjs` và `evidence-check.mjs` trước khi đề xuất.
3. **Đã được catalog đáp ứng:**
   Chỉ ra khóa học hoặc bài học cụ thể trong catalog hiện tại (`catalog.json`) đã phủ nội dung này.
4. **Cần cập nhật khóa có sẵn:**
   Chỉ ra khóa hiện có cần bổ sung hoặc sửa đổi.

---

## Chạy song song nhiều app

Nhiều app (Claude Code, Codex, Antigravity...) có thể chạy cùng lúc trên cùng máy và cùng thư mục repo, mỗi app một khóa khác nhau. Quy ước:

- Mỗi app nhận một khóa cụ thể (Human chỉ định `slug`). Không giao cùng một `slug` cho hai app; không chạy role `01-path` khi có app khác đang chạy khóa.
- Mọi thay đổi `backlog.json` và `decisions/` đi qua `plan-update.mjs` và `next.mjs --write` trong khóa `.course-plan/.locks/plan`; `export-catalog.mjs` và `import-local.ts` dùng khóa `.course-plan/.locks/local-db`. Khóa quá hạn (app chết giữa chừng) tự được gỡ.
- Không sửa file skill (`.claude/skills/`) khi có app khác đang chạy khóa; khi commit, chỉ add đúng file của khóa hoặc thay đổi mình làm.

---

## Bảng Model cho Subagents

Coordinator chạy bằng model của session, không dừng, không báo trước; ghi tên model coordinator vào `run-log.jsonl` và `run-report.md`. Session chạy skill này dùng `sonnet` (`terra`) với effort `low`, hoặc chạy ở chế độ 1 model `hydrogen` với effort `medium`; không dùng `haiku` (`luna`) cho coordinator.

Khi chạy chế độ 1 model (`hydrogen`), Coordinator và các role của `course-planner` đều dùng `hydrogen` (`Model: "inherit"` trên Antigravity) theo mức effort:
- Coordinator (session): `medium`
- `roles/01-path.md`: `high` (dựng skill map chuẩn từ tài liệu chính thức)
- `roles/02-candidate.md`: `high` (thẩm định trùng lặp catalog, tính khả thi và soạn `evaluation` + `handoff`)

Nếu nền tảng không hỗ trợ truyền effort riêng cho từng child, giữ `Model: "inherit"` theo effort của session và ghi chú trong `run-report.md`.
