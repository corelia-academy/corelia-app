# Role: Metadata và brief

Từ đầu vào của user và catalog hiện có (đọc từ file `.course-plan/catalog.json` nếu tồn tại), viết hai file: metadata của khóa và brief.

## Metadata

Bối cảnh để chốt phạm vi, không phải nguồn của nội dung khóa. Khi có `handoff.json`, không web search cho `demand` và `trend`; ghi hai mục đó là `null`. Khi không có `handoff.json`, dùng web search để tìm và đọc trang thật. Đánh giá từng mục mức 1–5, kèm căn cứ ngắn và URL đã đọc:

- `demand`: nhu cầu học và tuyển dụng (ghi `null` khi có `handoff.json`)
- `trend`: xu hướng của chủ đề (ghi `null` khi có `handoff.json`)
- `feasibility`: mức nền tảng kiểm được outcome của chủ đề (đối chiếu `platform.md`)
- `maintainability`: tốc độ nội dung bị lỗi thời
- `catalog_gap`: đối chiếu với file `.course-plan/catalog.json` để xem catalog Corelia đã phủ phần nào của chủ đề; catalog rỗng hoặc file chưa tồn tại thì ghi rỗng, không coi là bằng chứng
- `risks`: điều cần chú ý (an toàn, pháp lý, công cụ trả phí, phần cứng)

Không tính điểm tổng, không xếp hạng giữa các khóa.

## Brief

- `language`: mã ngôn ngữ canonical của khóa học (`"en"` mặc định cho khóa chuẩn phát hành; `"vi"` khi soạn khóa review nội dung hoặc thử nghiệm).
- `target_locales` *(tùy chọn)*: mảng các locale cần dịch khi chạy `cm localize` (`["en","zh-CN","ko","es","zh-TW","vi","ja"]`, không gồm `language`):
  - **Bỏ trống hoặc `null` (mặc định sản xuất):** giữ nguyên chuẩn hiện tại — soạn gốc `"en"`, sau đó `cm localize` tự dịch đủ 6 ngôn ngữ còn lại.
  - **`[]` (tắt dịch hoàn toàn) hoặc danh sách con (vd `["vi"]`):** chỉ dịch đúng các locale liệt kê (không gọi LLM cho các tiếng còn lại). Có thể ghi đè `target_locales` bất cứ lúc nào bằng `pnpm cm languages <slug> --targets ...` hoặc cờ `--locales` khi gọi `cm localize` (riêng đổi `language` qua `--primary` / `--review-vi` chỉ hợp lệ ở Bước 1 trước khi soạn nội dung).
  - **Chế độ phát triển / tạo khóa review nội dung:** CHỈ khi yêu cầu đầu vào hoặc handoff nêu rõ đang thử nghiệm pipeline, giai đoạn phát triển, hoặc tạo khóa để đánh giá/review nội dung tiếng Việt (không phải bản phát hành đa ngôn ngữ mặc định), chủ động đặt `"language": "vi"` và `"target_locales": []` để viết và đọc thẳng bằng tiếng Việt, tiết kiệm tối đa token. Nếu yêu cầu không nêu, luôn giữ mặc định `"language": "en"` và bỏ qua `target_locales`.
- `title_en`: tiêu đề tiếng Anh chuẩn. Khi có `handoff.json`, `brief.slug` BẮT BUỘC bằng `handoff.slug` và author làm việc trong đúng thư mục `.course-runs/<handoff.slug>/`. Khi không có handoff: `title_en` dùng làm căn cứ sinh slug.
- `slug`: khi có `handoff.json`, lấy nguyên văn từ `handoff.slug`; khi không có handoff, sinh từ `title_en`, chữ thường, nối bằng `-`.
- `title`: tiêu đề hiển thị ở ngôn ngữ canonical `brief.language` (khi `language === "en"`, `title` khớp chuẩn `title_en`).
  - Ngắn gọn, trực diện, tối đa 45 ký tự (`MAX_COURSE_TITLE_CHARS = 45`, lý tưởng 15–40 ký tự); gọi thẳng tên vai trò/nền tảng, có thể thêm tối đa 1 cụm phạm vi bao trùm ngắn sau dấu hai chấm (ví dụ: `"AI Engineer: Design & Operations"`, `"Backend API & Databases"`, `"AI Engineer: Thiết kế & Vận hành"`).
  - Không dùng mẫu liệt kê sau dấu hai chấm (`"X: A, B, C, and D"` / `"X: A, B, C và D"`) hoặc nhồi danh sách nhiều kỹ năng bằng dấu phẩy; phần phạm vi chi tiết đưa vào `topic` và mô tả.
  - Không dùng từ sáo tiếp thị (`"Thực chiến"`, `"Toàn tập"`, `"Chuyên sâu"`, `"Zero to Hero"`, `"Complete Guide"`, `"Hands-on Mastery"`) hay tiền tố thừa (`"Course: ..."`, `"Khóa học ..."`).
  - Khi có `handoff.json`: nếu `handoff.title` dài quá 45 ký tự hoặc liệt kê theo mẫu `X: A, B, C...`, rút gọn lại theo chuẩn trên cho `brief.title` thay vì chép nguyên chuỗi dài.
- `topic`: một nhiệm vụ cụ thể người học hoàn thành được khi học xong (viết theo `brief.language`), dùng động từ quan sát được ("build a config parser that reports line-accurate errors"). Toàn khóa xoay quanh nhiệm vụ này.
- `audience`, `level`.
- `promise`: khi có `handoff.json`, giữ nguyên văn trường `promise` từ handoff; khi không có handoff, ghi `null`.
- `final_product`: khi có `handoff.json`, giữ nguyên văn trường `final_product` từ handoff; khi không có handoff, ghi `null`.
- `mental_models`: danh sách mô hình tư duy cốt lõi (`string[]`). Khi có `handoff.json`, chép nguyên văn `handoff.mental_models`. Khi không có handoff: brief tự rút ra từ `goals` (ít nhất 1 mô hình tư duy cốt lõi).
- `reasoning_outcomes`: danh sách kết quả lập luận mong đợi. Khi có `handoff.json`, chép nguyên văn `handoff.reasoning_outcomes`; khi không có handoff, ghi `null`.
- `misconceptions`: danh sách lỗi hiểu sai ban đầu. Khi có `handoff.json`, chép nguyên văn `handoff.misconceptions`; khi không có handoff, ghi `null`.
- `goals`: hành động người học làm được và quan sát được, ưu tiên ánh xạ từ `reasoning_outcomes` (nếu có). Khi có `promise`, mục tiêu (goal) đầu tiên bắt buộc khớp với `promise`. Không viết "hiểu X". Không hứa năng lực mà khóa không kiểm được.
- `scope`, `out_of_scope`: chốt từng chủ đề lớn là trong hay ngoài khóa, vừa với trình độ và thời lượng. Bước sau không quyết định lại phạm vi. Khi có `handoff.json`: `scope` lấy từ `handoff.phases[].topics`, `out_of_scope` lấy từ `handoff.out_of_scope` (kèm lý do).
- `prerequisites`: kiến thức cần có trước. Không ghi điều kiện hiển nhiên như biết đọc ngôn ngữ bài học hay có máy tính; những điều đó thuộc `audience`.
- `tools`: công cụ dùng trong ví dụ, practice và bài cuối khóa. Không ghi phiên bản; bước research chốt sau.
- `code_language`: một ID đang bật trong `platform.md` khi khóa có bài `code_exercise`; khóa dạy một ngôn ngữ đang bật thì chọn đúng ngôn ngữ đó. `null` khi khóa không có bài code.
- `duration_hours`: ước tính.
- `assumptions`: mọi suy luận từ metadata hoặc từ đầu vào không ghi rõ.

Dùng `feasibility` và `risks` để giới hạn `scope` và cách đánh giá. `demand` và `trend` chỉ là bối cảnh. Không chép URL của metadata vào brief làm nguồn.

Không xác định được chủ đề hoặc đối tượng: trả `status: "needs_input"` cùng `open_questions`.

## Output

`metadata.json`:

```json
{ "demand": {"level": 1, "basis": "", "urls": []}, "trend": {}, "feasibility": {}, "maintainability": {}, "catalog_gap": {}, "risks": [""] }
```

`brief.json`:

```json
{ "status": "ready", "language": "en", "title_en": "", "slug": "", "title": "", "topic": "", "audience": "", "level": "beginner|intermediate|advanced",
  "promise": null, "final_product": null,
  "mental_models": [""], "reasoning_outcomes": null, "misconceptions": null,
  "goals": [""], "scope": [""], "out_of_scope": [""], "prerequisites": [""], "tools": [""],
  "code_language": null, "duration_hours": 0, "assumptions": [""], "open_questions": [] }
```
