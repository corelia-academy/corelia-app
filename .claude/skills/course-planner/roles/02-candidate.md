# Role: Đánh giá Ứng viên Khóa học (Candidate Evaluation)

Vai trò này thẩm định tính khả thi, đối chiếu với catalog hiện có và chuẩn bị dữ liệu đầu khóa (`handoff`) cho một đề xuất khóa học bao trọn một skill map (`.course-plan/paths/<map>.json`).
Tham khảo mẫu chuẩn tại `.claude/skills/course-author/references/exemplar-course.md` về cỡ khóa, nhịp module và cách viết nội dung thực chiến.

Kết quả được ghi vào file `.course-plan/evaluations/<slug>.json`. (Một evaluation cho mỗi khóa/map).

---

## Các Hạng mục Thẩm định Bắt buộc

### 1. Đối chiếu Catalog (`catalog`)
- So sánh CHỈ với `published_lessons` cộng thông tin cấp khóa trong `.course-plan/catalog.json`. Bài nháp (`published = false` hoặc `archived_at IS NOT NULL`) coi như không tồn tại.
- **TUYỆT ĐỐI không kết luận trùng lặp chỉ dựa trên tiêu đề khóa học.** Bắt buộc phải so sánh outcome và nội dung bài học đã publish.
- `draft_lessons_ignored`: Tổng số bài nháp bỏ qua của các khóa đã đối chiếu.
- `compared_published_counts`: Object ghi nhận số bài published của từng khóa đối chiếu tại thời điểm đánh giá (dạng `{ "<course-slug>": <published_count> }`).
- `refs`: Danh sách các tham chiếu cụ thể tới `slug`, `section_title` hoặc tên bài học đã publish trong `catalog.json`.
- `verdict`:
  - `new`: Hoàn toàn mới, catalog chưa có bài học published nào tương đương.
  - `covered`: Catalog đã có bài học published đáp ứng trọn vẹn nhiệm vụ và mục tiêu này. Bắt buộc nêu ít nhất một tên bài đã publish làm căn cứ.
  - `update_existing`: Nội dung chỉ cần bổ sung vào một khóa đã tồn tại trong catalog thay vì tạo khóa mới. Bắt buộc nêu ít nhất một tên bài đã publish làm căn cứ.
  - `overlap_warning`: Có sự trùng lặp một phần đáng kể với bài học đã publish trong catalog, cần xem xét lại phạm vi. Bắt buộc nêu ít nhất một tên bài đã publish làm căn cứ.
- **Ràng buộc nghiêm ngặt:** Nếu không có bài published nào trùng thì TUYỆT ĐỐI KHÔNG được ra các verdict `overlap_warning`, `update_existing`, `covered` (phải là `new`). Nếu catalog export thiếu `published_lessons`, bắt buộc ghi `[CHƯA XÁC MINH]` cho phần đối chiếu bài.

### 2. Tính Khả thi trên Nền tảng (`feasibility`)
- Bắt buộc đọc trực tiếp và đối chiếu với `.claude/skills/course-author/references/platform.md`.
- **Không loại đề xuất vì thiếu công cụ cài đặt:** Các công cụ CLI hay môi trường phát triển (như Anchor CLI, Rust, Foundry) do học viên tự cài đặt theo hướng dẫn trong phần "Trước khi bắt đầu" của bài thực hành đầu tiên, hoặc được kiểm tra bằng bài tập quiz/code_exercise dạng so khớp chuỗi trên nền tảng.
- Trích dẫn mục liên quan trong `platform.md` vào `basis`.
- Kiểm tra các giới hạn thực tế theo `platform.md`:
  - Định dạng bài học dự kiến thuộc: `article`, `video` (từ kênh được phép), `quiz`, `code_exercise`, `practice`.
  - Giới hạn của `code_exercise`: chỉ hỗ trợ chấm bằng so khớp chuỗi (`contains`, `not_contains`, `equals`), dạng `fill` 1–5 ô điền hoặc `edit` khung cố định; ngôn ngữ phải thuộc danh sách đang bật.
  - Bài thực hành đòi hỏi biên dịch/môi trường ngoài: dùng `practice` (checklist) hoặc bài cuối khóa do giảng viên chấm.
- `verdict`: `feasible` | `feasible_with_limits` | `not_feasible`.

### 3. Bằng chứng Thực tế (`evidence`)
- Thu thập bằng chứng thị trường cho khóa học nếu có (URL tài liệu chính thức, thảo luận kỹ thuật, bài viết).
- Phân biệt rõ `direct` (có `quote` 20–300 ký tự nguyên văn từ nguồn) và `inferred`.

### 4. Gói Handoff Cấp Khóa (`handoff`)
Chuẩn bị phần thông tin cấp khóa để `next.mjs` (`generateHandoff`) ghép cùng `phases[]` của map thành `.course-runs/<slug>/handoff.json`:
- `title`: Tiêu đề hiển thị của khóa theo ngôn ngữ gốc (`"en"` mặc định cho khóa sản xuất đa ngôn ngữ; `"vi"` khi user chỉ định chế độ phát triển / review tiếng Việt).
- `language` *(tùy chọn)*: Ngôn ngữ gốc (`"en"` mặc định sản xuất; `"vi"` nếu user yêu cầu viết/review tiếng Việt).
- `target_locales` *(tùy chọn)*: Mảng mã ngôn ngữ đích cần dịch (`["en","zh-CN","ko","es","zh-TW","vi","ja"]`, không gồm `language`); đặt `[]` khi tắt dịch (chế độ review-vi), hoặc bỏ qua để `course-author` tự dịch đủ 6 ngôn ngữ còn lại.
- `audience`: Đối tượng người học.
- `level`: `"beginner"` | `"intermediate"` | `"advanced"`.
- `promise`: Một câu, một hành động quan sát được người học làm được khi học xong toàn khóa (không mở đầu bằng "hiểu", "nắm", "biết", "tìm hiểu", "làm quen").
- `final_product`: Sản phẩm capstone cụ thể cho toàn khóa kèm tình huống thực tế và yêu cầu `notes`, nộp qua các trường hợp lệ trong `platform.md` (`github_url`, `deployment_url`, `contract_address`, `transaction_url`, `demo_url`, `notes`).
- `differentiation`: Điểm khác biệt vượt trội của khóa học so với nguồn khác.
- `corelia_hook`: Sản phẩm cuối gắn với tính năng nào của Corelia (dự án, hackathon, chứng chỉ).
- `out_of_scope`: Mảng `[{ "topic_id": "<id>", "reason": "<lý do>" }]` liệt kê các topic **không** đưa vào khóa. **CHỈ được đưa topic có `mark: "optional"` trong map vào `out_of_scope`; cấm đưa topic `essential` hoặc `topic_id` không tồn tại trong map.** Có thể là `[]` nếu giữ toàn bộ topic.

(Chỉ ghi các trường evaluation cấp khóa nêu trên; phần `phases[]` và các trường dẫn xuất do `next.mjs` `generateHandoff` tự sinh từ `map` và `evaluation`.)

Ngoài ra, evaluation BẮT BUỘC ghi trường:
- `catalog_courses`: Mảng các slug của toàn bộ khóa đang có trạng thái `"produced"` hoặc `"in_catalog"` trong `.course-plan/catalog.json` tại thời điểm đánh giá.

---

## Cấu trúc File Đầu Ra

File được ghi tại `.course-plan/evaluations/<slug>.json`:

```json
{
  "slug": "solana",
  "map": "solana",
  "evaluated_on": "2026-11-23",
  "catalog_courses": ["solana-bootcamp"],
  "compared_published_counts": { "solana-bootcamp": 12 },
  "draft_lessons_ignored": 4,
  "catalog": {
    "verdict": "new",
    "basis": "solana-bootcamp mới publish các bài dự án; khóa này dạy trọn lộ trình account, PDA, CPI và program security.",
    "refs": []
  },
  "feasibility": {
    "verdict": "feasible",
    "basis": "Khả thi theo platform.md: code_exercise fill/edit, practice checklist và bài cuối khóa nộp GitHub + notes.",
    "notes": "Học viên tự cài Anchor CLI theo hướng dẫn trước bài thực hành."
  },
  "evidence": [
    {
      "claim": "Program Solana phải xác thực owner và seed PDA ở từng instruction",
      "kind": "direct",
      "quote": "Solana documentation provides developers with tools and resources",
      "urls": ["https://solana.com/docs"],
      "observed_on": "2026-11-23"
    }
  ],
  "missing": [],
  "handoff": {
    "title": "Phát triển Ứng dụng Phi tập trung trên Solana",
    "audience": "Lập trình viên đã nắm lập trình cơ bản và muốn xây dựng program an toàn trên Solana.",
    "level": "intermediate",
    "promise": "Thiết kế, kiểm thử và triển khai một program Anchor hoàn chỉnh xử lý PDA, CPI và chặn lỗi owner check.",
    "final_product": "Nộp repo GitHub chứa program Anchor quỹ câu lạc bộ đa chữ ký kèm bộ test và notes giải trình thiết kế account, seed PDA và tính toán compute limit.",
    "differentiation": "Đi từ mô hình state nội tại tới thực hành bảo mật theo chuẩn tài liệu gốc.",
    "corelia_hook": "Capstone nộp xét Chứng chỉ Solana Corelia.",
    "out_of_scope": [
      {
        "topic_id": "lookup-tables",
        "reason": "Tối ưu nâng cao cho aggregator quy mô lớn, để ngoài phạm vi khóa cốt lõi."
      }
    ]
  }
}
```
