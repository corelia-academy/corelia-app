# Quy tắc viết bài: Code exercise

Áp dụng kèm `roles/05-lesson/common.md`.

## Code exercise

- `language` bằng `brief.code_language`; `mode` bằng `code_mode` của curriculum. `file_path` là tên file trần có đuôi đúng ngôn ngữ. Lesson có trường `reinforces` từ curriculum nêu mô hình bài code củng cố và lập luận người học phải làm.
- Dùng đúng tên file, hàm, kiểu đã ghi trong mô tả lesson.
- Theo mục "Chọn dạng `code_exercise`" trong `platform.md`. Mô tả lesson trong curriculum đã nêu chỗ điền hoặc chữ ký; không tự thêm chỗ điền quá 5 hay đổi dạng bài. Nếu mô tả đòi quá 5 chỗ điền, thu hẹp về phần cốt lõi theo `platform.md` và ghi thay đổi vào báo cáo, không hỏi lại user.
- Khi khóa dùng khung code chung:
- Mọi tên, chữ ký, chuỗi Display và tên file lấy từ `frame.md`; không tự đặt bản riêng. Chạy thật thấy khác khung thì không tự đổi khung: báo coordinator (nêu chỗ lệch và đề xuất), vẫn viết theo khung.
- Bỏ ràng buộc lấy tên từ `frame.md` khi bài không dùng `frame.md` (bài code độc lập để củng cố mô hình tư duy riêng).
- Instructions nêu rõ mô hình tư duy đang củng cố và lập luận người học phải làm (dự đoán, sửa chỗ vi phạm mô hình, điền đúng dòng thể hiện mô hình).
- **Cầu nối nhất quán với bài dạy trước (`worked_example` / `explanation`):** giữ nguyên mô hình dữ liệu, quy ước đơn vị (ví dụ per-million hay per-token), ngữ nghĩa biên (`>` hay `>=`) và yêu cầu bất biến đã dạy ở bài liền trước — không âm thầm đổi đơn vị hay bắt mẹo cú pháp/bất biến (như cấm `.shift()` để đòi `.slice(1)`) khi bài trước chưa chốt rõ. Đồng thời **đổi tình huống hoặc ca biên kiểm tra** (ví dụ đúng ngưỡng, vượt 1 token, kiểm không mutate đầu vào) để người học phải vận dụng quy tắc thay vì chép nguyên xi đoạn code mẫu.
- Instructions của bài `fill` không hứa sai rằng app biên dịch hay chạy test tự động (cấm viết "các test bên dưới kiểm tra"), đồng thời không chèn câu giải thích hạn chế kỹ thuật của bộ chấm chuỗi vào đề bài người học.
- **Kiểm định chất lượng đề `fill`:** `instructions` chỉ nêu yêu cầu đầu vào, đầu ra, quy tắc nghiệp vụ và ràng buộc kỹ thuật để người học tự suy luận; **tuyệt đối không đọc hộ công thức/toán tử từng biến** (ví dụ không viết "lấy `a` nhân `b` rồi cộng `c` nhân `d`") và không chép nguyên biểu thức trong `accepted_answers` vào `instructions`.
- `accepted_answers` phải bao phủ các cách viết tương đương hiển nhiên (bao gồm biến thể giao hoán phép nhân số học như `rates.x * usage.y + ...` song song `usage.y * rates.x + ...`), giữ gọn 1–5 biến thể tự nhiên để tránh chấm sai oan mà không bùng nổ tổ hợp.
- `fill`: `starter_source` có 1–5 chỗ trống `{{blank:<id>}}`, chỉ đặt ở phần là trọng tâm và có giá trị cốt lõi của outcome; phần còn lại cho sẵn. Mỗi chỗ trống có `accepted_answers` (mọi cách viết đúng thường gặp, mỗi cách một phần tử) và `feedback` giải thích khái niệm. `tests: []`. Starter chưa điền không được tự đạt.
- Với `fill`, bộ chấm chấm từng chỗ độc lập nên người học có thể chọn tổ hợp bất kỳ. Thiết kế `accepted_answers` sao cho mọi tổ hợp đáp án có thể ghép vào `starter_source` đều biên dịch được bằng toolchain của khóa. Đáp án làm tổ hợp không biên dịch (ví dụ một import và một kiểu trả về chỉ hợp lệ khi đi cùng nhau) thì bỏ khỏi `accepted_answers` hoặc đổi cách đặt chỗ trống để các chỗ không phụ thuộc nhau; việc biên dịch mọi tổ hợp và ghi kết quả vào `verification/<id>.md` do `cm verify` thực hiện.
  Để tránh bùng nổ tổ hợp, chỉ giữ tối đa 1–5 biến thể thực sự tự nhiên (đủ các dạng tương đương hiển nhiên như giao hoán phép nhân số học) cho mỗi chỗ trống. Writer không tự đánh dấu `not_run` cho kiểm tĩnh; `not_run` ở Tầng 1 chỉ do `cm verify` ghi (ngôn ngữ chưa hỗ trợ, thiếu toolchain, hoặc thiếu module/crate ngoài).
- `edit`: `starter_source` không có chỗ trống; `reference_solution` hoàn chỉnh; `tests` có ít nhất một test `required`. Starter phải chưa đạt mọi test required, `reference_solution` phải đạt mọi test required. Test kiểm điều bài dạy và chấp nhận mọi cách sửa đúng hợp lý. `blanks: []`.
- Gợi ý (`hints`, `feedback`, `failure_message`, hint của test) xếp từ chung đến cụ thể nhưng không chạm đáp án, vì app hiện mọi gợi ý cùng lúc. Chỉ hướng tư duy: câu hỏi nên tự đặt, khái niệm cần xem lại, cách thu hẹp lỗi. Không chứa định danh trùng với đáp án hoặc với `value` của test `contains`, không dán code giải, không dùng code block. `feedback`/`hints` chỉ về mô hình tư duy cần xem lại (P6).

## Output

Khối `code` trong `lessons/<lesson_id>.json`:

```json
"code": { "mode": "fill|edit", "language": "", "instructions": "", "file_path": "", "starter_source": "", "reference_solution": "", "hints": [""],
  "blanks": [{ "id": "", "accepted_answers": [""], "feedback": "" }],
  "tests": [{ "id": "", "kind": "contains|not_contains|equals", "value": "", "required": true, "description": "", "failure_message": "", "hint": "" }] }
```
