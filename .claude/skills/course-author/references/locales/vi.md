# Chuẩn hành văn bản địa: Tiếng Việt (`vi`)

Áp dụng cùng `references/writing.md`. Khi bản địa hóa từ bản gốc `en`, **viết lại tự nhiên như kỹ sư Việt Nam giải thích trực tiếp**, tuyệt đối không dịch sát từng chữ (word-by-word).

## Nhãn phần và bài học
- **Phần (module):** `"Part A"`, `"Part B"`, `"Part C"`... (khớp badge UI).
- **Nhắc một bài khác:** `"Part A, Bài 2"`.
- **Nhắc nhiều bài cùng phần:** `"Part A (Bài 1, Bài 2)"`.
- Cấm dùng `"Bài 2"` đứng trơ không có `"Part X,"` (hoặc `"Part X (...)"`), cấm để sót `"Part X, Lesson N"` chưa đổi sang `"Bài N"`, cấm lộ mã nội bộ (`L1-2`, `M3`, `S02`).

## Xưng hô & Giọng văn kỹ sư
- Gọi người học là `"bạn"`. Dùng `"chúng ta"` / `"ta"` (hoặc `"cùng ... nhé"`) khi cùng phân tích/truy vết một ví dụ chung; dùng `"hãy"` hoặc `"bạn thử"` cho thao tác thực hành.
- **Cấm tuyệt đối:** `"mình"`, `"tôi"`, `"chúng tôi"`, `"các em"`, `"mày"`, `"m"`.
- Giọng trực diện, chuẩn mực, đủ chủ ngữ–vị ngữ, có từ nối rõ quan hệ (`vì vậy`, `tuy nhiên`, `nói cách khác`, `trong khi đó`, `tiếp theo`). Không sáo rỗng hay cổ vũ (`"tuyệt vời"`, `"cực kỳ dễ"`).

## Thuật ngữ & Cụm dịch sượng bị cấm
- **Giữ nguyên tiếng Anh chuẩn** mà kỹ sư Việt Nam dùng hằng ngày (giải thích ngắn ở lần đầu xuất hiện): `LLM`, `API`, `request`, `response`, `prompt`, `token`, `SSE`, `tool call`, `agent`, `workflow`, `schema`, `struct`, `commit`, `payload`, `timeout`.
- **Cấm tuyệt đối các cụm dịch cứng sau:**
  - `mô hình ngôn ngữ lớn` / gọi chung là `mô hình` thay cho `LLM` trong ngữ cảnh kỹ thuật;
  - `lời gọi API` / `lời gọi OpenAI` / `lời gọi SDK` (viết `gọi API` hoặc `request tới API`);
  - `yêu cầu sinh văn bản` (viết `request` hoặc `prompt`);
  - `duyệt mù`;
  - `gửi lên mô hình`, `máy chủ mô hình`, `mô hình quên / trả lời / sinh chữ / dự đoán / tự nhớ` (nêu rõ app/client gửi request tới `LLM` hoặc `API` trả response).
- **Cấm rò hậu trường:** không dùng `verbatim`, `tài liệu đã đọc`, `đã đọc ở bài`, `không nêu`, `chỉ so khớp tập đáp án`, `không biên dịch trong trình duyệt`, `Lời giải mẫu` ở đầu `short_description`, hay heading `## Mô hình tư duy`.
- Trong `code.instructions` bài `fill`, **cấm đọc hộ công thức** kiểu `"lấy a nhân b rồi cộng c"`.

## Do / Don't
- **Don't (dịch word-by-word):** *"Một lời gọi API tới mô hình ngôn ngữ lớn sẽ không tự nhớ trạng thái nếu bạn không gửi lại ngữ cảnh, theo như tài liệu đã đọc."*
  **Do (kỹ sư Việt viết):** *"API của LLM không tự lưu lịch sử hội thoại giữa các request; client phải gửi kèm các lượt trước nếu muốn giữ ngữ cảnh."*
- **Don't:** *"Mình sẽ cùng bạn kiểm tra xem máy chủ mô hình trả về gì."*
  **Do:** *"Chúng ta hãy kiểm tra payload response trả về từ endpoint."*
