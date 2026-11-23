# Nguyên tắc tách nguyên lý và chuẩn thuật ngữ

Áp dụng chung cho mọi khóa học tự đủ (dựa trên ghi chú thiết kế 2026-11-12, đã bỏ hợp đồng khóa nền tảng/khóa kế thừa vì mỗi khóa là trọn một map tự đủ).

## 1. Tách nguyên lý bền khỏi công cụ đổi nhanh

- Phần lớn thời lượng và mọi `outcomes` cốt lõi dành cho nguyên lý và mô hình tư duy mà người dạy có nguồn chính thức xác nhận (ví dụ cách ký giao dịch, vòng đời giao dịch, nonce, mô hình trạng thái). Không có số phần trăm cố định; thước đo là: bỏ tên công cụ đi thì bài vẫn dạy được.
- Phần thao tác trên công cụ cụ thể (giao diện ví, trang explorer, CLI) giữ ngắn, đặt sau nguyên lý, và theo quy tắc `platform.md` về ảnh và ngày quan sát. Ưu tiên công cụ ổn định mà nguồn chính thức mô tả (tiêu chuẩn giao thức, CLI chính thức) khi người học ở trình độ dùng được; không bắt người mới đọc dữ liệu thô nếu khóa không dạy cách đọc.
- Câu dạy bằng nguyên lý ("giao dịch là chuỗi byte được ký bằng khóa riêng rồi gửi qua RPC") thay cho hướng dẫn bấm nút của một phiên bản giao diện.
- Không khẳng định một nguyên lý "không bao giờ đổi". Ghi phạm vi (giao thức, phiên bản) và nguồn cho từng định nghĩa cốt lõi.

## 2. Chuẩn thuật ngữ và bằng chứng đầu ra

- **Thuật ngữ nhất quán:** Một thuật ngữ chuẩn cho một khái niệm xuyên suốt toàn khóa, theo tài liệu chuẩn (RFC, EIP, đặc tả); tên kỹ thuật lõi giữ nguyên, không dịch bừa.
- **Độ phủ hạt nhân:** Không bỏ khái niệm nền tảng mà các bước/module sau trong khóa bắt buộc dùng (ví dụ dạy giao dịch mà thiếu nonce thì bài về replay hay thứ tự xử lý sẽ gãy).
- **Bằng chứng đầu ra:** Mọi outcome cốt lõi phải gắn hành động quan sát được: tự tính, tự debug một ví dụ hỏng, hoặc giải thích đúng/sai của một trạng thái. Phần không tự chấm được trên nền tảng thì nêu rõ phần bài kiểm và phần giảng viên chấm (theo quy tắc phủ outcome trong `roles/03-curriculum.md`).
