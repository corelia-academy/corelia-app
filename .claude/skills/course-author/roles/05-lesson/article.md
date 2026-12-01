# Quy tắc viết bài: Article

Áp dụng kèm `roles/05-lesson/common.md`.

### Article

Article `explanation` có ít nhất một sơ đồ trong `diagrams`, theo quy tắc sơ đồ trong `platform.md`. Thêm sơ đồ chỉ ở chỗ chữ đang kể một cấu trúc, luồng, quan hệ hoặc sự đối lập mà vẽ được trong giới hạn nền tảng, và tuân theo mục Minh họa bằng sơ đồ trong `principles.md`: tối đa một sơ đồ cho mỗi mục `##`, thường 1–3 sơ đồ cho cả bài, không vẽ trang trí. Mỗi sơ đồ đặt ngay sau đoạn nó minh họa và tham chiếu đúng một lần. Chữ và hình phải bổ trợ nhau: bỏ chữ vẫn nắm được ý chính từ nhãn và `alt`, bỏ hình vẫn hiểu trọn từ chữ, và đoạn văn dẫn người học nhìn hình bằng đúng nhãn node. Tình huống mở bài là một chỗ có thể có sơ đồ khi nó có nhiều bên (website, ví, contract...) hoặc có một điều cần nhìn thấy mới hiểu. Viết nhãn theo mục Nội dung sơ đồ trong `platform.md` (đọc to từng cạnh thành câu) và đặt node theo mục Bố cục sơ đồ (dòng chính trong một hàng, ưu tiên 2 hàng, nguồn phụ hợp lưu từ hàng trên). Việc kiểm tra `diagram-lint.ts` trên `lessons/<lesson_id>.json` do `cm verify` chạy sau khi nhận bài.

## Cấu trúc thân bài

Giữ quy tắc mở bài hiện có (mở bằng tình huống kỹ thuật thực tế người làm sản phẩm gặp — lỗi/log/hành vi quan sát được và câu hỏi mở bài; tránh tình huống giả lập rời rạc kiểu "tên là An" hay "viết 1 câu về HTTP").

Thân bài triển khai theo mạch tư duy từ hiện tượng tới vận dụng, **mỗi mục phải thêm thông tin mới — cấm phát biểu lặp lại cùng một quy luật qua nhiều mục**:
1. **Hiện tượng quan sát được**: kết quả lạ, thông báo lỗi, một giá trị hoặc hành vi bất thường.
2. **Mô hình tư duy**: giải thích cơ chế, quy luật, cấu trúc bản chất bên dưới giải thích hiện tượng đó (kèm sơ đồ nếu là bài `explanation`).
3. **Hệ quả dự đoán & lỗi thường gặp**: vận dụng mô hình để suy luận tình huống mới, hệ quả chi phí/kiểm thử và các hiểu nhầm phổ biến (từ `misconceptions`), giải thích vì sao sai. Có thể gộp thành một mục đối chiếu gọn (bảng hoặc gạch đầu dòng có giải thích) thay vì tách hai mục lặp ý nhau.
4. **Đoạn code ngắn minh họa (nếu có)**: đoạn code ngắn gọn (ưu tiên có kết quả chạy thật), chỉ đủ để thấy mô hình hoạt động và kết thúc bằng việc giải quyết trọn tình huống mở bài. TUYỆT ĐỐI KHÔNG viết thành hướng dẫn từng bước dựng tính năng. Nếu chỉ là đoạn trích ngắn chưa đủ ngữ cảnh để tự biên dịch riêng, gắn meta `illustrative` trong info string (ví dụ ```` ```ts illustrative ````); khối đã kèm kết quả chạy thật thì không gắn `illustrative`.
- Bốn/năm phần trên là mạch tư duy nội dung, không bê nguyên tên khung sư phạm làm tiêu đề mục (cấm đặt heading thô `## Mô hình tư duy`); dùng tiêu đề mục tự nhiên theo chủ đề bài học, thống nhất mở bài bằng heading `## Trước khi bắt đầu`, và không mở đầu `short_description` của bài `article` bằng nhãn nội bộ `Lời giải mẫu`.

## Mật độ & độ dài mục tiêu

- Nhằm giữ nhịp đọc gọn cho người tự học (không tính khối code): bài `explanation` mục tiêu **800–1.200 từ văn xuôi** (trần mềm 1.400 từ); bài `worked_example` mục tiêu **700–1.100 từ văn xuôi** kèm 1–2 khối code cô đọng có output thật. Vượt ngưỡng này cần rà cắt đoạn lặp trước khi giữ thêm chữ.
- Mỗi đoạn văn tập trung đúng **một ý chính**, giữ ngắn gọn (~2–4 câu), đưa kết luận hoặc cơ chế chính lên câu đầu đoạn rồi mới giải thích chi tiết.

## Output

Khối `article` trong `lessons/<lesson_id>.json`:

```json
"article": { "description_markdown": "", "diagrams": [{ "id": "", "alt": "", "nodes": [{ "id": "", "label": "", "col": 0, "row": 0 }], "edges": [{ "from": "", "to": "", "label": "", "route": "straight|arc_above|arc_below", "style": "solid|dashed", "crossed": false }] }] }
```
