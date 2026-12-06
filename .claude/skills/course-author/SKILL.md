---
name: course-author
description: Tạo và duyệt khóa học Corelia cục bộ theo learning-principles, mặc định dùng tiếng Anh làm bản gốc. Dùng khi cần soạn khóa, kiểm tra bản dịch hoặc chuẩn bị nhập khóa qua Corelia App MCP.
---

# Course author (Vai 2 — Self-Contained Generator)

Pipeline sản xuất khóa học chỉ gồm 2 vai: **Planner** (`course-planner`, đánh giá catalog & mở đơn `.course-runs/<slug>/order.json` qua `pnpm cm start <slug>`) và **Generator** (`course-author`, thực thi qua `pnpm cm` để dựng blueprint/handoff nếu chưa có, soạn, kiểm chứng, dịch và import khóa học). Toàn bộ trạng thái của khóa học nằm gọn trong một thư mục duy nhất `.course-runs/<slug>/` (không phụ thuộc `.course-plan/backlog.json`). Bạn là coordinator của vai Generator: điều phối, kiểm output và quyết định bước tiếp theo; nội dung của từng bước do child (subagent) viết theo đúng file role.

Trước khi bắt đầu, đọc `references/principles.md`, `references/writing.md` và `references/platform.md`. Ba file này là chuẩn chung; mọi role đều phải tuân theo. `principles.md` là bản của trang `/learn/learning-principles`, không sửa trong skill; quy ước viết riêng của skill đặt ở `writing.md`.

## Đầu vào từ user

- Tên khóa và chủ đề
- Đối tượng, trình độ
- Phạm vi và ngoại phạm vi, nếu có
- Map/track trong catalog, nếu có

Nếu có file `.course-runs/<slug>/order.json` nhưng **chưa có `handoff.json`**: chạy **Bước 0 (Blueprint nội bộ)** bên dưới ngay trong `.course-runs/<slug>/` để dựng `map.json` (nếu chưa có bản tái sử dụng), `blueprint.json` và sinh `handoff.json` qua `pnpm cm build-handoff <slug>` — không hỏi lại các trường đã có trong `order.json`.

Nếu đã có file `.course-runs/<slug>/handoff.json`: lấy `slug` (chính là tên thư mục), tên khóa (`title`), đối tượng (`audience`), trình độ (`level`), `map`, `map_kind`, `phases` (phạm vi bài theo map), `out_of_scope`, cùng `promise`, `final_product`, `differentiation`, `corelia_hook`, `mental_models`, `misconceptions`, `reasoning_outcomes` từ file này; không hỏi lại các trường đã có. `brief.slug` bắt buộc trùng với `handoff.slug`.

Khi không có cả `order.json` lẫn `handoff.json`: thiếu tên khóa hoặc đối tượng thì hỏi user, không tự đoán.

## Ngôn ngữ khóa học (mặc định vs bật/tắt theo khóa)

- **Ưu tiên đọc từ `handoff.json`:** nếu `handoff.json` có `language` hoặc `target_locales`, bước 1 (`brief`) kế thừa đúng các giá trị đó (trừ khi user chỉ định ghi đè rõ ràng).
- **Mặc định sản xuất (không đổi):** soạn bản gốc `"en"` (`brief.language = "en"`, bỏ trống `brief.target_locales`) để `pnpm cm localize <slug>` tỏa ra đủ 6 locale còn lại.
- **Chế độ phát triển / tạo khóa review nội dung:** khi user hoặc handoff cho biết đang phát triển, chạy thử hoặc tạo khóa để đánh giá chất lượng nội dung trực tiếp bằng tiếng Việt, coordinator/brief chủ động đặt `brief.language = "vi"` và `brief.target_locales = []` (hoặc dùng `pnpm cm languages <slug> --review-vi` ở Bước 1 trước khi soạn nội dung) để không chạy dịch đa ngôn ngữ.
- **Tùy chỉnh ngôn ngữ:** `--targets <vi,ja|all|none>` (qua `pnpm cm languages <slug>`) và cờ import `import-local.ts --locales=...` / `--no-locales` có thể bật/tắt bất cứ lúc nào. Riêng đổi ngôn ngữ gốc `brief.language` (`--primary <loc>` / `--review-vi`) chỉ hợp lệ ở Bước 1 trước khi khóa có `curriculum.json`, `final_assignment.json` hoặc `lessons/*.json`.

## Thư mục làm việc

Mỗi khóa một thư mục `.course-runs/<slug>/` ở gốc repo. Không commit thư mục này.

```
order.json         (từ Planner: pnpm cm start <slug>)
map.json           bước 0a (copy tự động từ .course-plan/paths/ hoặc dựng mới bằng course-planner/roles/01-path.md)
blueprint.json     bước 0b (thẩm định trùng lặp catalog, tính khả thi & khung handoff)
handoff.json       bước 0c (sinh bởi pnpm cm build-handoff <slug>)
phase-state.json   tiến độ phase tự chứa (cập nhật bởi pnpm cm phase-done <slug>)
metadata.json      bước 1
brief.json         bước 1
research.json      bước 2
curriculum.json    bước 3
labels.json        (script labels.mjs sau bước 3)
frame.md           bước 3 (chỉ khi khóa dùng chung khung code)
reviews/curriculum.json
lessons/<lesson_id>.json
reviews/<lesson_id>.json
reviews/<id>.r<N>.json  (bản lưu từng vòng review của bước 4, 6, 7 với N từ 1; bản cuối vẫn là reviews/<id>.json)
verification/<lesson_id>.md
final_assignment.json
run-log.jsonl      (pnpm cm tự ghi log các bước qua run-log-lib.mjs; CLI thủ công: run-log.mjs)
reviews/course.json bước 7
```

Mỗi file chỉ do một child ghi. Child đọc file của bước trước, không sửa file của bước khác.

## Các bước

| Bước | Role | Đầu vào | Đầu ra |
|---|---|---|---|
| 0a | `../course-planner/roles/01-path.md` *(chỉ khi chưa có `map.json` approved)* | `order.json`, `docs/learn/learn-proposal.md` | `map.json` |
| 0b | `../course-planner/roles/02-candidate.md` *(khi chưa có `handoff.json`)* | `order.json`, `map.json`, `.course-plan/catalog.json`, `platform.md` | `blueprint.json` |
| 0c | CLI `pnpm cm build-handoff <slug>` | `order.json`, `map.json`, `blueprint.json` | `handoff.json`, `phase-state.json` |
| 1 | `roles/01-brief.md` | `handoff.json` (hoặc đầu vào user), catalog hiện có | `metadata.json`, `brief.json` |
| 2 | `roles/02-research.md` | `brief.json` | `research.json` |
| 3 | `roles/03-curriculum.md` | `brief.json`, `research.json` | `curriculum.json`, `final_assignment.json` |
| 4 | `roles/04-curriculum-review.md` | các file bước 1–3 | `reviews/curriculum.json` |
| 5 | `roles/05-lesson/` (`common.md` + file loại bài) | output `lesson-context.mjs`, `frame.md` (nếu có) | `lessons/<id>.json`, `verification/<id>.md` |
| 6 | `roles/06-lesson-review/` (`common.md` + file loại bài) | lesson, output `lesson-context.mjs`, `verification/<id>.md` | `reviews/<id>.json` |
| 7 | `roles/07-course-review.md` | `brief.json`, `curriculum.json`, digest, `frame.md` (nếu có) | `reviews/course.json` (hoặc `reviews/course.<phase_id>.json`) |

### Bước 0: Blueprint nội bộ (khi đã có `order.json` nhưng chưa có `handoff.json`)
1. **Bước 0a (`map.json`):** Nếu `.course-runs/<slug>/map.json` chưa tồn tại hoặc chưa `status: "approved"`:
   - Gọi role `.claude/skills/course-planner/roles/01-path.md` nghiên cứu tài liệu chính thức và dựng `.course-runs/<slug>/map.json` theo schema `phases[]` → `topics[]` (`status: "draft"`).
   - Chạy kiểm tra bắt buộc:
     1. `node .claude/skills/course-planner/scripts/plan-lint.mjs .course-runs/<slug>/map.json`
     2. `node .claude/skills/course-planner/scripts/evidence-check.mjs .course-runs/<slug>/map.json`
   - Khi cả hai đạt, đặt `status: "approved"`. (Tùy chọn: có thể lưu thêm một bản sao vào `.course-plan/paths/<map>.json` để chia sẻ tái sử dụng cho cả team.) Nếu fail sau 2 lần sửa: dừng và ghi lý do vào `.course-runs/<slug>/run-report.md`.
2. **Bước 0b (`blueprint.json`):** Dựa trên `order.json`, `map.json`, `.course-plan/catalog.json` (đối chiếu khóa Prod trong `order.related_prod_courses`) và `references/platform.md`, gọi role `.claude/skills/course-planner/roles/02-candidate.md` ghi `.course-runs/<slug>/blueprint.json` gồm `catalog`, `feasibility`, và `handoff` (`title`, `audience`, `level`, `promise`, `final_product`, `differentiation`, `corelia_hook`, `out_of_scope` chỉ trỏ topic `optional`; kế thừa `language`/`target_locales` từ `order.json`). Kiểm bằng `plan-lint.mjs .course-runs/<slug>/blueprint.json` và `evidence-check.mjs .course-runs/<slug>/blueprint.json` (nếu có URL bằng chứng).
3. **Bước 0c (`handoff.json`):** Chạy `pnpm cm build-handoff <slug>` để xác thực toàn bộ hợp đồng `map.json` + `blueprint.json` và xuất `.course-runs/<slug>/handoff.json` cùng `.course-runs/<slug>/phase-state.json`. Sau bước này, chạy liên tục Bước 1–7 qua `pnpm cm`.

Khi `handoff.json` có `phases[]` (chế độ theo phase):
- Bước 1 (`brief`) chạy **1 lần cho cả khóa**.
- Sau đó mỗi phase lặp tuần tự: Bước 2 (`research`) → Bước 3 (`curriculum`) → Bước 4 (`curriculum-review`) → Bước 5–6 (`run-course` chỉ chạy lesson của phase hiện tại) → Bước 7 (`course-review`) → `pnpm cm phase-done <slug>` (kiểm 4 gate và ghi tiến độ vào `.course-runs/<slug>/phase-state.json`, đồng bộ `.course-plan/backlog.json` nếu tồn tại). `cm` tự lưu file từng phase và dựng `research.json`/`curriculum.json` gộp.

Bước 5 và 6 chạy theo từng lesson. Các lesson không phụ thuộc nhau có thể chạy song song, mỗi lesson một child; mỗi coordinator chạy tối đa 4 child cùng lúc, vì quota model dùng chung giữa các app chạy song song. Bài nối tiếp nội dung bài trước hoặc dùng lại khung code của bài trước phải chờ bài trước viết xong (để đọc `prev_lesson_path`).

## Gọi child

Các bước 1–7 LUÔN chạy qua một đường duy nhất là CLI `pnpm cm` (không điều phối thủ công bằng `invoke_subagent` cho bước 1–7):
- Bước 1–4 và 7: chạy `pnpm cm run-step <slug> <brief|research|curriculum|curriculum-review|course-review>`.
- Bước 5–6: chạy `pnpm cm run-lesson <slug> <lesson_id>` hoặc `pnpm cm run-course <slug>`.
- Chốt phase (chế độ theo phase): chạy `pnpm cm phase-done <slug>` sau Bước 7 để kiểm 4 gate và ghi `produced_phases`.
- Xem tiến độ: `pnpm cm status <slug>` (hoặc `node .claude/skills/course-author/scripts/course-status.mjs .course-runs/<slug>`).

Coordinator chỉ can thiệp trực tiếp khi có ngoại lệ hoặc lệnh từ user:
- Chạy child kiểm chứng Tầng 2 (`tier: 2` có `not_run_reason == null`) khi `pnpm cm` trả `needs_coordinator`, ghi từng bước vào mục `## Tầng 2` trong `verification/<id>.md` theo đúng cú pháp ``- `<step_id>` — status: pass | fail | not_run (<bằng chứng thực tế hoặc lý do>)`` (văn xuôi tự do thiếu `step_id`/`status:` sẽ bị `verification-lib.mjs` từ chối), rồi chạy lại `pnpm cm run-lesson` (hoặc `pnpm cm verify <slug> <id> --write` để đồng bộ `verification/<id>.json`).
- Xử lý ngoại lệ `quá_trần`, `upstream: "research" | "curriculum" | "frame"`, hoặc chạy `pnpm cm run-lesson ... --notes <file>` / `pnpm cm run-step ...` theo chỉ định của user.
- Khi `pnpm cm` dừng vì provider lỗi, đọc nhãn `[error_kind=<loại>]` trong thông báo lỗi (với `run-course`, nhãn nằm trong lý do dừng). Coordinator không tự mở child làm thay bước 1–7: child dùng chung hạn mức với provider vừa lỗi, lại mang theo context của coordinator, nên tốn quota gấp nhiều lần một lượt gọi qua `cm`.
  - `quota`: provider của bước và `fallback` trong profile đều đã hết hạn mức. Dừng khóa, báo user bước hoặc lesson đang dừng và provider hết quota; chạy lại đúng lệnh đó sau khi quota được cấp lại.
  - `rate_limit`, `timeout`, `transient_startup`: chạy lại đúng lệnh `pnpm cm` một lần sau ít phút; vẫn lỗi thì dừng và báo user.
  - `schema`, `permission`, `other`: đọc thông báo lỗi và file raw output (nếu có) rồi xử lý theo mục ngoại lệ tương ứng; không xử lý được thì báo user.
- Chuyển provider khi hết quota do `cm` làm, theo khối `fallback` trong `agent-profile.json` (`{"enabled": true, "provider", "model", "effort", "on_rate_limit": true}`). `cm` không gọi fallback trùng provider và model với bước vừa lỗi.
- Khi user chỉ định làm một bước bằng child ngoài `cm`: review do child sinh ra không được ghi thẳng vào `reviews/`. Ghi child output ra file tạm rồi chạy `pnpm cm record-review <slug> <review_id> <file> --model <nhãn child> [--tokens N] [--duration-ms N]` (`review_id` là `<lesson_id>`, `curriculum[.<phase>]` hoặc `course[.<phase>]`); lệnh này kiểm schema, lưu vòng `.r<N>.json`, chạy `review-lint.mjs` và ghi run-log. Các bước khác do child làm (viết, sửa bài) ghi run-log bằng `run-log.mjs` với số liệu thật child báo về.
- `cm` ghi sha256 của mọi file output nó tạo (`research.json`, `research/*.json`, `curriculum.json`, `curriculum/*.json`, `final_assignment.json`, `frame.md`, `lessons/*.json`, `reviews/<id>.json`) vào `provenance.jsonl`. `phase-done` (Gate 4), `status` và `import-local.ts` chặn khi file không có trong `provenance.jsonl` hoặc hash lệch bản ghi gần nhất. Không sửa `provenance.jsonl` bằng tay.
- File sửa ngoài `cm` chỉ được ghi nhận bằng `pnpm cm accept-manual <slug> <file...> --reason "<lý do>"` (đường dẫn tính từ `.course-runs/<slug>/`) trong hai trường hợp: user chỉ định làm bước đó ngoài `cm` (lý do ghi lại nguyên văn chỉ định của user), hoặc coordinator sửa `frame.md` và đồng bộ bài theo mục khung code. Không dùng `accept-manual` cho file do child làm thay khi provider lỗi. Khóa tạo trước khi có `provenance.jsonl` thì user tự chạy `pnpm cm accept-manual <slug> --all --reason "..."` sau khi kiểm tra nội dung; coordinator không chạy lệnh `--all`. Mọi file `source: manual` hiện trong `pnpm cm status` và log của `import-local.ts`.

`pnpm cm` tự đóng gói bundle (gồm role chung + role theo loại bài, `references/principles.md`, `references/writing.md`, `references/platform.md`, `references/platform-diagrams.md` với article/video, `frame.md` nếu có, và output `lesson-context.mjs`), tự kiểm tra schema (`ajv`) trước khi ghi file, tự gọi provider theo profile, và tự ghi `run-log.jsonl` qua `run-log-lib.mjs` (kèm `tokens`/`duration_ms` thật khi provider báo, kể cả lượt fail schema hoặc bị từ chối quyền). Coordinator **không** tự gọi `run-log.mjs` cho các bước chạy qua `cm`; bước nào không chạy qua `cm` thì bắt buộc ghi log như mục ngoại lệ ở trên. Tầng 1 (biên dịch tĩnh + `lesson-lint.mjs`) do `cm verify` chạy; không mở child kiểm chứng cho Tầng 1.

Child không gọi child khác, không sửa file ngoài phạm vi đầu ra được giao, không ghi lên DB.

Việc user gọi skill này là cho phép coordinator chạy `pnpm cm` và spawn child Tầng 2 khi cần trong phạm vi một khóa; không hỏi lại. Quyền này không mở rộng sang việc khác ngoài khóa đang làm.

## Tách nguyên lý và chuẩn thuật ngữ

Mọi khóa học tuân theo `references/foundation.md`: tách nguyên lý bền khỏi công cụ đổi nhanh, giữ thuật ngữ chuẩn nhất quán toàn khóa, và gắn outcome cốt lõi với hành động quan sát được. Mỗi khóa bao trọn một skill map tự đủ, không phụ thuộc cứng khóa khác.

## Khung chuẩn cho khóa có code

Khóa có `brief.code_language` mà curriculum quyết định dùng chung khung code: bước 3 ghi thêm `frame.md` (xem `roles/03-curriculum.md`), bước 4 kiểm nó (tiêu chí `frame`). Khi có khung, mọi child viết lesson và review nhận đường dẫn `frame.md`. Lệch giữa bài và khung: child báo, coordinator sửa `frame.md` một lần rồi đồng bộ các bài bị ảnh hưởng. Khóa có các bài code ngắn, độc lập để củng cố mô hình tư duy riêng không cần tạo `frame.md`.

Sau mỗi bài viết xong, coordinator chạy `node .claude/skills/course-author/scripts/lesson-lint.mjs .course-runs/<slug> <lesson_id>`: khi khóa có `frame.md`, công cụ tự động kiểm tra chuỗi khung `frame.md` mà bài trích lại (giới hạn: chỉ bắt chuỗi lệch 1–2 ký tự; các chuỗi viết khác hẳn hoặc đổi vai trò do reviewer kiểm ở tiêu chí `frame_consistency`). Mọi chuỗi cùng vai trò nhưng khác chữ là không đạt. Khóa không có `frame.md`: công cụ bỏ qua kiểm tra chuỗi khung.

## Chuẩn bị trước khi viết lesson

Ngay sau bước 1, trước bước 2, coordinator kiểm công cụ để chạy kiểm chứng cho `brief.code_language` và `brief.tools` (ví dụ `cargo --version` cho Rust, hoặc runtime có sẵn trong container mà máy đã có). **Cài tạm để kiểm chứng (user đã duyệt sẵn, không hỏi):** package/công cụ dev cần để chạy kiểm chứng bài (ví dụ SDK của khóa như `@solana/web3.js` đúng phiên bản ghim trong research, `typescript`, `tsx`, loader) được cài vào MỘT thư mục tạm riêng ngoài repo (`mktemp -d`), chỉ từ registry chính thức (npm, crates.io, PyPI...), đúng phiên bản ghim trong `research.json` nếu có, và xóa sạch thư mục tạm ngay sau khi dùng xong. Không hỏi user và không ghi `not_run` chỉ vì thiếu loại công cụ này. Giới hạn: không cài vào repo hay global, không sửa `package.json`/lockfile của repo, không đổi PATH hoặc cấu hình hệ thống, không cài trình cài đặt/ứng dụng/runtime hệ thống (CLI chuỗi như `solana`, Docker, WSL distro, Node/Python/Rust toolchain), không tải image/container. Cài mà fail (registry lỗi, thiếu mạng) thì ghi `not_run` kèm lý do. Mọi tài nguyên tạm khác do child tạo (validator cục bộ, ledger, keypair tạm, file nháp) cũng tự dọn khi xong, không hỏi. Khi có `handoff.json`, nếu thiếu công cụ ngoài nhóm cài tạm ở trên: TUYỆT ĐỐI không hỏi user, không pull, tải hay cài; ghi nhận `not_run` cho mọi bước kiểm chứng cần công cụ đó và đưa vào báo cáo cuối. Khi không có handoff: thiếu công cụ ngoài nhóm cài tạm thì hỏi user đúng một lần, kèm các lựa chọn: dùng image/container chính thức (phải nêu tên image và dung lượng vì là tải file), user tự cài, hoặc ghi `not_run` cho mọi bước cần công cụ đó. Có công cụ thì ghi phiên bản đang dùng để các child chạy cùng một môi trường.

## Khi nào hỏi user

Chỉ hỏi khi contract không quyết định được. Các trường hợp dưới đây contract đã quyết định, không hỏi:

- Caption không xác định được đoạn video: theo `roles/05-lesson/video.md` (đổi ứng viên, hoặc article).
- Bài `fill` cần hơn 5 chỗ điền, hoặc logic không chấm được bằng so khớp chuỗi: theo mục "Chọn dạng `code_exercise`" trong `platform.md`.
- Outcome "tự viết trọn vẹn" chỉ kiểm được từng phần: theo mục phủ outcome trong `roles/03-curriculum.md`.

Khi có handoff: TUYỆT ĐỐI không hỏi user giữa chừng; các trường hợp thiếu công cụ được ghi `not_run`, lần chạy lại bị từ chối với đúng lý do cũ thì đánh dấu bài đó bị kẹt, tiếp tục các phần khác và đưa vào báo cáo cuối. (Lưu ý: Review không được coi `not_run` ở phần cốt lõi là `pass`; bài bị kẹt vì thế sẽ được nhập với `published = false`).

Khi KHÔNG có handoff: hỏi khi thiếu tên khóa hoặc đối tượng, thiếu công cụ kiểm chứng (mục trước), hoặc lần chạy lại bị từ chối với đúng lý do cũ (mục Kiểm output và chạy lại). Có handoff thì lấy các trường từ handoff, không hỏi lại.

## Model

Model và effort cho các bước 1–7 được cấu hình tập trung trong `scripts/course-manager/profile.ts` (xem/chỉnh bằng `pnpm cm profile show|set`); Coordinator không đổi sang tự điều phối bước 1–7 bằng subagent thủ công.

| Bước / Vai trò | Model (Claude) | Model (ChatGPT) | Effort |
|---|---|---|---|
| Bước 1: metadata, brief | `haiku` | `luna` | `low` |
| Bước 2: research | `haiku` | `luna` | `medium` |
| Bước 3: curriculum | `sonnet` | `terra` | `high` |
| Bước 4: review curriculum | `sonnet` | `terra` | `high` |
| Bước 5: viết lesson | `haiku` | `luna` | `xhigh` (`article`, `video`, `code_exercise`) / `high` (`quiz`, `practice`) |
| Bước 5 (Tầng 2): chạy kiểm chứng (`## Tầng 2` trong `verification/<id>.md`) | `haiku` | `luna` | `low` |
| Bước 6: review lesson | `sonnet` | `terra` | `medium` (không đổi theo loại bài) |
| Bước 7: review cấp khóa | `sonnet` | `terra` | `medium` |

Cấu hình mặc định trong `scripts/course-manager/profile.ts` (`defaultAgentProfile()`) và bảng trên dùng chung một bộ số này. Trong profile, `lesson:quiz` và `lesson:practice` mặc định chỉ đặt `{ "effort": "high" }` để kế thừa provider/model từ `lesson`; các loại bài khác dùng thẳng `lesson` (vẫn có thể đặt target đầy đủ cho `lesson:<type>` khi cần).

### Chế độ 1 model (`hydrogen`) — cấu hình qua profile `cm`

Khi chạy chế độ một model (`hydrogen` / Gemini 4 Hydrogen), các bước 1, 3, 4, 5, 6, 7 dùng `agy` với `hydrogen` (`effort` `medium`/`high`), còn bước 2 (`research`) dùng `claude` (`haiku`, effort `xhigh`) vì `agy` CLI không có tool đọc trực tiếp URL mà research phải đọc nguồn chính thức. Cấu hình tương ứng đặt trong `.course-runs/<slug>/agent-profile.json` qua `pnpm cm profile set`; Coordinator chỉ mở child Tầng 2 (`Model: "inherit"`, mức `medium`) khi `pnpm cm` trả `needs_coordinator`.

| Vai trò | Provider / Model | Effort | Lý do phân mức |
|---|---|---|---|
| Coordinator (session) | Session model | `medium` | Điều phối ngoại lệ qua `pnpm cm`, kiểm chứng Tầng 2 |
| Bước 1: metadata, brief | `agy` / `hydrogen` | `medium` | Trích xuất cấu trúc từ handoff/catalog |
| Bước 2: research | `claude` / `haiku` | `xhigh` | `agy` CLI không có tool đọc trực tiếp URL, mà research phải đọc nguồn chính thức |
| Bước 3: curriculum | `agy` / `hydrogen` | `high` | Thiết kế cấu trúc, `outcomes`, `mental_models`, `code_exercise` và `final_assignment` |
| Bước 4: review curriculum | `agy` / `hydrogen` | `high` | Cổng kiến trúc chặn lỗi flow/format trước khi sinh bài |
| Bước 5: viết lesson | `agy` / `hydrogen` | `high` | Viết bài dạy đầy đủ, ví dụ chạy thật, sơ đồ, blank/test `code_exercise`, quiz |
| Bước 5 (Tầng 2): chạy kiểm chứng (`## Tầng 2` trong `verification/<id>.md`) | Child Tầng 2 | `medium` | Chạy các bước `tier: 2` có `not_run_reason == null` và ghi output thật vào mục `## Tầng 2` |
| Bước 6: review lesson | `agy` / `hydrogen` | `high` | Đối chiếu từng tiêu chí cố định trên 1 lesson và file verification |
| Bước 7: review cấp khóa | `agy` / `hydrogen` | `high` | Tổng hợp chéo toàn khóa qua digest, bắt mâu thuẫn và sai thứ tự khái niệm |

Ở bước 5, child viết lesson soạn `verification_plan` gắn rõ `tier: 1` (kiểm tĩnh do `cm verify` chạy) hoặc `tier: 2` (bước thực thi). Chỉ khi bài có bước `tier: 2` với `not_run_reason == null` và chưa có mục `## Tầng 2` trong `verification/<id>.md`, `cm run-lesson` mới dừng trước review và trả `needs_coordinator` để coordinator giao child kiểm chứng Tầng 2 (`haiku` / `luna` mức `low`, hoặc `hydrogen` mức `medium`) chạy các bước đó và ghi kết quả vào mục `## Tầng 2`. Child viết lesson sửa bài theo output thật qua patch khi có `fail`.

Child viết lesson chỉ nhận phần research thuộc `source_ids` của lesson và các `misconceptions`, `setup_steps`, `videos` của topic liên quan (kèm hồ sơ nội dung video và đoạn phát được chọn nếu là bài video), không nhận toàn bộ `research.json`.

## Kiểm output và chạy lại

Sau mỗi child, kiểm output theo phần **Output** trong file role: đủ trường bắt buộc, đúng kiểu, ID tham chiếu tồn tại, không vi phạm `platform.md`. Kết quả kiểm là: đạt, hoặc không đạt kèm lý do cụ thể (trường nào, sai gì).

Với curriculum, kiểm cấu trúc gồm: mỗi outcome nằm trong `check_lesson_ids` hoặc `final_assignment.outcome_ids`; mọi `final_assignment.outcome_ids` thuộc `outcomes`; mỗi bài `fill` có tối đa 5 chỗ điền trong mô tả. Coordinator chạy `node .claude/skills/course-author/scripts/curriculum-lint.mjs .course-runs/<slug>` để kiểm tra các ràng buộc tất định về bài video (ứng viên primary, trần mỗi module, đoạn phát ≤ 720s hoặc cả video ≤ 900s có bằng chứng, giải trình cho primary không dùng và cho khóa 0 video); còn dòng báo lỗi thì coi là không đạt. Coordinator sinh nhãn bằng `node .claude/skills/course-author/scripts/labels.mjs .course-runs/<slug>` sau bước 3 và sau mỗi lần curriculum đổi thứ tự.

**Cổng trước reviewer (bước 5 → 6).** Lesson chỉ được chuyển cho reviewer khi: (1) kết quả `cm verify` Tầng 1 không có check nào `fail` (bước không chạy được vì thiếu toolchain, không cài được package npm hoặc crate/ngôn ngữ chưa hỗ trợ ghi rõ `not_run` kèm lý do) và `lesson-lint.mjs` cho kết quả `ok`; (2) nếu có bước `tier: 2` với `not_run_reason == null`, file `verification/<lesson_id>.md` đã có mục `## Tầng 2`. `pnpm cm run-lesson` tự kiểm cổng này; nếu patch xong mà Tầng 1/`lesson-lint` vẫn fail, `cm` tự retry patch lỗi máy tối đa 2 lần mỗi vòng (không tính vào số vòng review), hết 2 lần mới đánh dấu `cần_sửa`. Với khóa có bài `fill`, `lesson-lint` kiểm số ô điền, marker, và câu hứa app chạy test; `cm verify` biên dịch `reference_solution` và toàn bộ tổ hợp đáp án.

**Mọi `blocking` đều bắt buộc sửa.** Review trả `needs_fix` khi còn một `blocking` bất kể category (xem phân loại trong `roles/06-lesson-review/common.md`). `minor` còn lại không chặn và được liệt kê ở báo cáo cuối; không mở vòng sửa chỉ vì `minor`.

Sau mỗi review (bước 4 `curriculum`, bước 6 `<lesson_id>`, bước 7 `course`), `pnpm cm` tự lưu bản của vòng đó thành `reviews/<id>.r<N>.json` (với `N = số bản r* hiện có + 1`), giữ bản mới nhất ở `reviews/<id>.json`, rồi chạy `review-lint.mjs` (nếu `reviews/<id>.json` hiện có không trùng bản `.r<N>.json` nào, tức bị ghi ngoài `cm`, `cm` lưu nó thành vòng kế tiếp trước khi ghi đè; `pnpm cm status` cảnh báo các review thiếu lịch sử vòng); có dòng lỗi thì coi là `needs_fix`. Vòng sửa bài sau khi đã tồn tại luôn dùng JSON Patch (RFC 6902); từ vòng review `N >= 2`, khi có thông tin patch `.cm-cache/<id>.patch.r<N>.json`, `cm` gửi cho reviewer bundle rút gọn gồm issue vòng trước, danh sách field đã patch và nguyên mục `##`/object chứa đoạn sửa (thiếu file patch thì review đầy đủ). Issue `blocking` của bước 7 quay lại chạy sửa đúng bài được nêu rồi review lại bài đó. `review-lint.mjs` kiểm cả `reviews/course.json` và tự bỏ qua `*.r<N>.json`.

Lesson có sơ đồ: chạy thêm `deno run -A --no-config scripts/studio/diagram-lint.ts lessons/<lesson_id>.json`; còn dòng báo lỗi thì kết quả là không đạt, kèm đúng các dòng đó.

- **Đạt:** sang bước sau.
- **Không đạt, hoặc review trả `needs_fix`:** `cm` tự chạy patch cho lesson (giữ nguyên phần đã đạt), hoặc coordinator gọi lại `run-step` cho bước 1–4.
- **Ngoại lệ cần coordinator (`needs_coordinator`, `quá_trần`, quay lại bước 2/3):** coordinator chỉ can thiệp khi `cm` trả `needs_coordinator` kèm lý do (thiếu mục `## Tầng 2` cần child kiểm chứng chạy bước `tier: 2`, hoặc review có issue `blocking` gắn `upstream: "research" | "curriculum" | "frame"`), khi bài chạm trần 3 vòng `quá_trần`, hoặc khi cần quay lại bước 2/3. Khi có handoff mà lần chạy lại vẫn kẹt với đúng lý do cũ: đánh dấu bài học bị kẹt, tiếp tục các bài khác và đưa vào báo cáo cuối. Khi KHÔNG có handoff, dừng và báo user lý do, bước và file liên quan.

## Chạy tiếp và trần số vòng viết-review

Khi bắt đầu một khóa học hoặc tiếp tục sau khi bị gián đoạn:
1. Chạy `pnpm cm status <slug>` (hoặc `node .claude/skills/course-author/scripts/course-status.mjs .course-runs/<slug>`).
2. Chạy `pnpm cm run-course <slug>` (hoặc `pnpm cm run-lesson <slug> <lesson_id>`) cho các bài chưa hoàn thành (`chưa_viết`, `chờ_kiểm_chứng`, `chờ_review`, `cần_sửa`), không làm lại các bước đã `đạt`.
   - Khi Human hoặc review ngoài yêu cầu sửa bài đã `đạt` (kể cả thuộc phase đã chốt), ghi từng ghi chú thành từng dòng vào file tạm rồi chạy `pnpm cm run-lesson <slug> <lesson_id> --notes <file>` (vẫn giữ trần `max_cycles`).
3. Trần vòng lặp: Mỗi bài học tối đa 3 vòng viết–review (bước 5 → bước 6). Nếu sau 3 vòng bài vẫn ở trạng thái `cần_sửa`, `cm` dừng ở trạng thái `quá_trần`, coordinator tiếp tục các bài khác và báo user ở báo cáo cuối cùng.

Research thiếu nguồn hoặc lỗi từ `curriculum.json`/`frame.md` (review đặt `upstream: "research" | "curriculum" | "frame"` trên issue `blocking`) thì `cm` trả `needs_coordinator`; coordinator quay lại chạy bước 2/3 hoặc sửa `frame.md`, rồi chạy lại các bài bị ảnh hưởng. Không coi `unverified` ở phần cốt lõi là `pass`; giữ nguyên các issue blocking khác khi chạy lại.

## Kiểm chứng bước thực hành

Mỗi lesson có ví dụ chạy được, `code_exercise` hoặc `practice` phải có `verification/<id>.md`:
- Phần **Tầng 1** và **Lesson Lint** do `pnpm cm verify --write` sinh tự động và giữ nguyên mục `## Tầng 2` nếu đã có; đồng thời xuất sidecar `verification/<id>.json` dùng chung cho `cm status`, `review-lint` và `check-draft`.
- Child kiểm chứng chỉ chạy các bước `verification_plan` có `tier: 2` (kể cả bài cũ thiếu `tier`) với `not_run_reason == null` và ghi kết quả vào mục `## Tầng 2` trong `verification/<id>.md` theo đúng từng dòng:
  ``- `<step_id>` — status: pass | fail | not_run (<bằng chứng thực tế, lệnh/output hoặc lý do>)``
  (Không viết văn xuôi tự do bỏ sót `<step_id>` hoặc `status:`; sau khi ghi xong phải chạy lại `pnpm cm run-lesson` hoặc `pnpm cm verify <slug> <id> --write` để cập nhật `verification/<id>.json`). Bước `tier: 2` đã có `not_run_reason != null` được `cm verify` ghi thẳng thành `not_run: <lý do>`, không cần spawn child.

- **Tầng 1 — Biên dịch / kiểm tra tĩnh cô lập:** mọi khối code trong markdown người học thấy (trừ nhóm output, gồm khối gắn meta `output` như ```` ```text output ````, và khối gắn `illustrative`), toàn bộ tổ hợp `accepted_answers` của `code_exercise` và `practice.checklist_items[].snippet` được `cm verify` biên dịch/kiểm tra cú pháp-kiểu trong thư mục tạm. Với TS/JS dùng package npm ngoài, `cm verify` tự cài và ghim phiên bản vào `.cm-cache/verify-deps/` để typecheck thật; `not_run` ở Tầng 1 chỉ do `cm verify` ghi (ngôn ngữ chưa hỗ trợ, thiếu toolchain, không cài được package npm / tên package không hợp lệ, Rust crate ngoài, hoặc khối `illustrative`). Bài có khối kết quả chạy (`output`) bắt buộc có bước `tier: 2` trong `verification_plan`.
- **Tầng 2 — Dịch vụ ngoài / tài khoản thật / giao diện / cài package tạm (được `not_run` kèm lý do hợp lệ):**
  - Child Tầng 2 được cài package từ registry chính thức vào thư mục tạm cô lập theo đúng phiên bản ghi trong bài rồi xóa sạch sau khi chạy (`"Cần cài package"` không phải lý do `not_run` hợp lệ).
  - Bước cần giao diện (trình duyệt, IDE, ví): dùng computer use, ghi lại thao tác và kết quả quan sát được.
  - Không dùng ví, private key, tài khoản hay tiền thật. Chỉ các bước cần tài nguyên ngoài/dịch vụ chưa có trên máy hoặc DB thực hành riêng mới ghi `not_run` kèm lý do cụ thể; không lấy lý do thiếu DB/dịch vụ ngoài để bỏ qua kiểm chứng biên dịch ở Tầng 1.

Nếu user chọn tự chạy, child chỉ chuẩn bị danh sách bước cần chạy; user điền kết quả vào mục `## Tầng 2` cùng file.

**Tài nguyên riêng của khóa.** Trước khi giao bước kiểm chứng đầu tiên, coordinator chạy `node .claude/skills/course-author/scripts/resources.mjs <slug>` và đưa JSON in ra cho mọi child kiểm chứng: validator cục bộ dùng `rpc_port`, `faucet_port`, `dynamic_port_range`; server ví dụ của bài thực hành dùng cổng trong `app_ports`; database Postgres tạm (trong container `supabase_db_corelia-app`) dùng tên `temp_db`, tạo khi cần và `DROP` khi xong. Không dùng cổng mặc định (8899, 3000...) hay tên DB tự đặt khi chạy kiểm chứng, vì app khác có thể đang chạy khóa khác cùng lúc; trong chữ người học vẫn ghi cổng mặc định, ghi là substitution trong `verification/<id>.md`. Khi khóa xong (hoặc dừng hẳn), chạy `resources.mjs <slug> --release`.

Kết quả thật khác với kết quả mong đợi trong bài thì lesson không đạt, child sửa bài theo kết quả thật.

## Hoàn thành

### Bản dịch và đích import

- Trước khi gửi draft, chạy `pnpm cm check-draft <slug>`. Xử lý các bài chưa đạt bằng `run-lesson` hoặc sửa đầu vào bằng `run-step`, rồi chạy lại kiểm tra. `push` tự chặn nếu review bài, curriculum review, course review, lint hoặc review bản dịch trong gói chưa đạt. Ghi rõ các mục `unverified` khi bàn giao.
- Khi user góp ý bài đã đạt, chạy `pnpm cm run-lesson <slug> <lesson-id> --notes <file>` để sửa, kiểm chứng và review lại bài. Chạy `pnpm cm run-step <slug> course-review --phase <id>` để review lại phase đã chốt, hoặc bỏ cờ `--phase` đối với khóa không chia phase. Dịch lại các bài bị ảnh hưởng và chạy lại `check-draft`. Khi có link draft, rà hiển thị bài, quiz, ảnh và bản dịch trước khi báo user; ghi rõ chỗ chưa kiểm tra nếu thiếu tài khoản hoặc môi trường.
- Kiểm tra provider bằng `pnpm cm providers` và profile hiệu lực bằng `pnpm cm profile show <slug>` trước khi giao bước sinh nội dung. Provider trên từng máy có thể khác cấu hình mặc định của repo.
- Sau khi chốt nội dung, chạy `pnpm cm localize <slug>` và `pnpm cm localize-lint <slug>` cho khóa có ngôn ngữ đích. Dùng `pnpm cm localize <slug> --phase <id>` để dịch các module của một phase đã đủ bài. Khóa chỉ có ngôn ngữ gốc dùng `pnpm cm languages <slug> --targets none` theo yêu cầu.
- Khi user yêu cầu đưa lên App, chạy `pnpm cm login --app-mcp <url>` cho đúng môi trường. CLI mở trình duyệt để admin đăng nhập và bấm **Cho phép**, sau đó lưu phiên ở thư mục người dùng. Chạy `pnpm cm push <slug> --app-mcp <url>` với cùng URL để ghi draft. Thêm `--release` khi user yêu cầu phát hành khóa hoàn chỉnh. Nếu phiên hết hạn, chạy lại `login`. Automation đã có access token admin có thể truyền qua `CORELIA_APP_MCP_TOKEN`. Dùng kết nối OAuth của MCP client nếu đang gọi tool trực tiếp.
- Khi gọi tool trực tiếp, chạy `pnpm cm export-import <slug>`. Dùng SHA-256 và số byte mà lệnh in ra để gọi `app_prepare_course_import`. Gửi nguyên byte file đến upload URL bằng HTTP PUT với `Content-Type: application/json`, gọi `app_preview_course_import`, rồi dùng token trả về cho `app_commit_course_import`. Nếu chạy PowerShell, dùng `curl.exe --upload-file` hoặc `Invoke-WebRequest -Method Put -InFile`. Giữ upload URL trong phiên đang thao tác.
- App MCP ghi ID nguồn vào `app-import-source-id.txt`; dữ liệu test trong Docker local dùng `course_id.txt`. Giữ ID nguồn khi bổ sung phase hoặc ngôn ngữ vào draft. Để đồng bộ bản sửa local vào đúng draft đang duyệt, chạy `pnpm cm push <slug> --app-mcp <url> --update-draft <id>` với ID trên link draft. Preview liệt kê mục đổi. Chế độ này cập nhật bài, câu hỏi, mục và bản dịch theo ID hiện có. Thêm phase hoặc ngôn ngữ dùng push thông thường. Nếu báo xung đột App Editor, đối chiếu bản local với bản đang có trên App trước khi tiếp tục. Draft cũ cần gửi lại gói gốc theo đường import thường để thiết lập bản đối chiếu nếu các hàng còn khớp.
- Để release từ MCP client, gọi `app_preview_course_release` với ID khóa và toàn bộ ngôn ngữ đích đã chốt. Sau khi xem preview, gọi `app_release_course` với cùng ID, ngôn ngữ và token. Nếu release lỗi sau khi import xong, dùng ID draft đã trả để chạy lại bước release. Khóa đã publish phải hoàn tất trước khi phát hành vì luồng import chỉ bổ sung draft.

### Kiểm tra nội dung và import DB local

Trước khi báo xong: chạy `node .claude/skills/course-author/scripts/lesson-lint.mjs .course-runs/<slug>` và `node .claude/skills/course-author/scripts/review-lint.mjs .course-runs/<slug>` trên toàn khóa, và `deno run -A --no-config scripts/studio/diagram-lint.ts lessons/<lesson_id>.json` cho mọi bài có sơ đồ.

Điều kiện hoàn thành:
- **Khi KHÔNG có handoff:** Khóa xong khi mọi file ở trên đạt, mọi kiểm tra máy móc không còn dòng lỗi và mọi review là `pass`. Còn dòng lỗi thì khóa chưa xong. Không tự import mà chờ lệnh từ user.
- **Khi CÓ handoff:** Khóa đủ điều kiện nhập khi mọi dòng lỗi của `lesson-lint`, `review-lint`, `diagram-lint` chỉ thuộc các bài bị kẹt (các bài quá trần 3 vòng viết–review chưa đạt) và mọi bài khác đều ở trạng thái `đạt` (review `pass`). Nếu còn dòng lỗi ở bài không kẹt thì chưa nhập.

Báo user:

- Danh sách module, lesson và loại bài
- Các bước thực hành `not_run` và lý do
- Các `open_questions` còn lại trong research

Khi user chọn kiểm tra trên Supabase local và khóa đủ điều kiện nhập ở trên, coordinator thực hiện các bước sau:
- Lấy `SERVICE_KEY` tự động từ lệnh `supabase status` của stack local (chỉ nhắm `127.0.0.1:54321`, không đọc từ file `.env`, tuyệt đối không in key ra log hay báo cáo).
- Nếu stack local không chạy hoặc không lấy được key: không tự ý khởi động stack; DỪNG, báo cáo ghi rõ lệnh nhập thủ công để Human chạy.
- Chạy script import: `deno run -A --no-config .claude/skills/course-author/scripts/import-local.ts .course-runs/<slug>`.
  - Với khóa **chế độ theo phase** (`handoff.json` có `phases[]`): chạy import sau mỗi lần `pnpm cm phase-done <slug>` thành công (bằng chính lệnh trên). Khóa giữ `courses.published = false` cho tới khi import phase cuối; mỗi lần import sau chỉ chèn section, lesson, question và ảnh của phase mới chốt, giữ nguyên nhãn và trạng thái bài kẹt của các phase đã import trong DB.
  - Với khóa **legacy** (không có `phases[]`): nhập một lần khi xong toàn khóa; script mặc định dừng nếu khóa đã tồn tại trong DB local.
  - Script tự động xác định các bài bị kẹt bằng logic chung với `course-status.mjs` (mọi bài không ở trạng thái `đạt`; ở chế độ theo phase lấy trạng thái DB cho bài đã import và file cho bài mới); các bài đó được nhập với `published = false`.
  - Nếu còn bài bị kẹt ở phase cuối hoặc chưa tới phase cuối, khóa mang `data.is_updating = true`; tới phase cuối không còn bài kẹt thì ghi `false`.
  - Ở phase cuối (hoặc khóa legacy): nếu mọi bài đều bị kẹt, khóa được lưu với `courses.published = false`; không có bài nào bị kẹt thì khóa và toàn bộ bài học được publish bình thường.
  - Lần import đầu, khóa có `handoff.json` được gắn ảnh bìa: PNG chỉ có `handoff.cover_label` (nhãn tiếng Anh in hoa chép từ map, ví dụ `BACKEND ENGINEER`), dùng chung cho mọi ngôn ngữ, lưu ở `cdn/course-thumbnails/<course_id>/cover.png`. Thiếu hoặc sai `cover_label` thì import dừng; thêm nhãn vào map và `handoff.json` rồi chạy lại. Các lần import sau không đổi ảnh. Khóa đã import khi chưa có ảnh: chạy `scripts/studio/backfill-covers.ts --apply --course-id <id> --label "<NHÃN>"`.
- Đối với khóa có `kind: complete_existing`: không nhập DB, báo cáo nêu rõ lý do (pipeline chỉ tạo khóa mới; import dừng khi khóa tồn tại).
- Cuối cùng, coordinator xuất file báo cáo tổng kết `.course-runs/<slug>/run-report.md` và in cùng nội dung ra màn hình. Khi KHÔNG có handoff, không tự import mà chờ lệnh từ user.
