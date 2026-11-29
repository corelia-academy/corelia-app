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

- `title_en`: tiêu đề tiếng Anh chuẩn. Khi có `handoff.json`, `brief.slug` BẮT BUỘC bằng `handoff.slug` và author làm việc trong đúng thư mục `.course-runs/<handoff.slug>/`. Khi không có handoff: `title_en` dùng làm căn cứ sinh slug.
- `slug`: khi có `handoff.json`, lấy nguyên văn từ `handoff.slug`; khi không có handoff, sinh từ `title_en`, chữ thường, nối bằng `-`.
- `title`: tiêu đề tiếng Việt hiển thị trên thẻ khóa học.
  - Ngắn gọn, trực diện, tối đa 45 ký tự (`MAX_COURSE_TITLE_CHARS = 45`, lý tưởng 15–40 ký tự); gọi thẳng tên vai trò/nền tảng, có thể thêm tối đa 1 cụm phạm vi bao trùm ngắn sau dấu hai chấm (ví dụ: `"AI Engineer: Thiết kế & Vận hành"`, `"Backend API & Cơ sở dữ liệu"`, `"Lập trình React"`).
  - Không dùng mẫu liệt kê sau dấu hai chấm (`"X: A, B, C và D"`) hoặc nhồi danh sách nhiều kỹ năng bằng dấu phẩy; phần phạm vi chi tiết đưa vào `topic` và mô tả.
  - Không dùng từ sáo tiếp thị (`"Thực chiến"`, `"Toàn tập"`, `"Chuyên sâu"`, `"Từ Zero đến Hero"`) hay tiền tố thừa (`"Khóa học ..."`).
  - Khi có `handoff.json`: nếu `handoff.title` dài quá 45 ký tự hoặc liệt kê theo mẫu `X: A, B, C...`, rút gọn lại theo chuẩn trên cho `brief.title` thay vì chép nguyên chuỗi dài.
- `topic`: một nhiệm vụ cụ thể người học hoàn thành được khi học xong, dùng động từ quan sát được ("viết bộ đọc một file cấu hình và báo lỗi đầu tiên"). Toàn khóa xoay quanh nhiệm vụ này.
- `audience`, `level`.
- `promise`: khi có `handoff.json`, giữ nguyên văn trường `promise` từ handoff; khi không có handoff, ghi `null`.
- `final_product`: khi có `handoff.json`, giữ nguyên văn trường `final_product` từ handoff; khi không có handoff, ghi `null`.
- `mental_models`: danh sách mô hình tư duy cốt lõi (`string[]`). Khi có `handoff.json`, chép nguyên văn `handoff.mental_models`. Khi không có handoff: brief tự rút ra từ `goals` (ít nhất 1 mô hình tư duy cốt lõi).
- `reasoning_outcomes`: danh sách kết quả lập luận mong đợi. Khi có `handoff.json`, chép nguyên văn `handoff.reasoning_outcomes`; khi không có handoff, ghi `null`.
- `misconceptions`: danh sách lỗi hiểu sai ban đầu. Khi có `handoff.json`, chép nguyên văn `handoff.misconceptions`; khi không có handoff, ghi `null`.
- `goals`: hành động người học làm được và quan sát được, ưu tiên ánh xạ từ `reasoning_outcomes` (nếu có). Khi có `promise`, mục tiêu (goal) đầu tiên bắt buộc khớp với `promise`. Không viết "hiểu X". Không hứa năng lực mà khóa không kiểm được.
- `scope`, `out_of_scope`: chốt từng chủ đề lớn là trong hay ngoài khóa, vừa với trình độ và thời lượng. Bước sau không quyết định lại phạm vi. Khi có `handoff.json`: `scope` lấy từ `handoff.phases[].topics`, `out_of_scope` lấy từ `handoff.out_of_scope` (kèm lý do).
- `prerequisites`: kiến thức cần có trước. Không ghi điều kiện như biết đọc tiếng Việt hay có máy tính; những điều đó thuộc `audience`.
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
{ "status": "ready", "title_en": "", "slug": "", "title": "", "topic": "", "audience": "", "level": "beginner|intermediate|advanced",
  "promise": null, "final_product": null,
  "mental_models": [""], "reasoning_outcomes": null, "misconceptions": null,
  "goals": [""], "scope": [""], "out_of_scope": [""], "prerequisites": [""], "tools": [""],
  "code_language": null, "duration_hours": 0, "assumptions": [""], "open_questions": [] }
```
