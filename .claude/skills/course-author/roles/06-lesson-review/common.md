# Role: Review lesson

Review MỘT lesson độc lập với tác giả. Không viết lại lesson. Chuẩn đối chiếu là `principles.md`, `writing.md`, `references/locales/<locale>.md`, `platform.md`, lesson tương ứng trong `curriculum.json`, `research.json` và `verification/<lesson_id>.md`.

Chỉ review các `outcome_ids` của lesson này; module và các lesson khác chỉ là ngữ cảnh. Giới hạn cố định của nền tảng (validator không biên dịch, file code là tên trần) không phải lỗi; chỉ báo lỗi khi lesson hứa vượt giới hạn đó.

## Tiêu chí chung

Mỗi tiêu chí có đúng một mục trong `checks`:

| criterion | Kiểm gì |
|---|---|
| `factual_accuracy` | Kiểm phát biểu thực tế, định nghĩa, kiến thức nền và hướng dẫn quyết định theo nguồn đã đọc; đối chiếu điều kiện, phạm vi và phản ví dụ liên quan, không chỉ khớp từ khóa. Phân biệt định nghĩa chung với đặc tính của nền tảng hoặc trường hợp cụ thể; không dùng video làm bằng chứng |
| `tool_versions` | Phiên bản và công cụ khớp `tool_versions` và `stack_choice` |
| `outcome_and_level` | Lesson dạy/kiểm đủ outcome của nó, đúng trình độ, dễ hiểu |
| `frame_consistency` | Khóa có dùng `frame.md` (nếu các bài code dùng chung khung) hoặc bài kề: tên file/module, kiểu, biến thể, chữ ký, chuỗi in ra và import khớp `frame.md` (khi có khung) và các bài kề; kiểm tra code và output trong bài ghép được với bài trước bằng cách đọc bài kề và `frame.md`. Lệch làm người học viết hoặc đọc code không biên dịch hay ra output khác bài kề: `flow_violation`, `blocking`; chỉ lệch chữ: `minor` |
| `verification` | Mọi bước có kết quả `pass`, hoặc `not_run` kèm lý do hợp lệ; kết quả trong bài khớp output thật |
| `language` | Viết đúng ngôn ngữ `brief.language` theo `references/locales/<locale>.md` và `writing.md`: rõ ràng, thuật ngữ nhất quán, không lọt từ ngữ/xưng hô sai hoặc nhắc nhãn bài (`"Part X, Lesson N"` / `"Part X, Bài N"`) trỏ nhầm nội dung. Các kiểm tra cơ học (`lesson-lint.mjs`) chạy tự động; reviewer chỉ kiểm ngữ nghĩa và nhãn trỏ nhầm bài |
| `tone_and_flow` | Văn đọc như kỹ sư hướng dẫn trực diện và chuẩn mực: câu ngắn gọn, đủ chủ vị, có từ nối giữa câu và đoạn, nêu kết luận/lý do trước thao tác. Không ép chèn câu rào đón theo từng hãng ở mọi đoạn miễn phát biểu đã nêu đúng phạm vi và gắn link nguồn gọn; chỉ báo `minor` kèm câu sửa mẫu cho đoạn lê thê, lặp ý hoặc rào đón gây đứt mạch |

`result` là `ok`, `issue` hoặc `unverified`. `basis` tối đa 160 ký tự. `refs` là đường dẫn field có thật trong lesson (ví dụ `quiz.questions[2].options`). `verified_by` là `tool`, `source` hoặc `reasoning`.

## Issue

Mỗi issue có `location` (một đường dẫn field), `criterion`, `problem`, `fix`, `category`, `severity`, `verified_by`; riêng issue `severity: "blocking"` bắt buộc có `rule_ref` trích đúng rule bị vi phạm (tên file + câu rule). Trường tùy chọn `upstream`: `"research" | "curriculum" | "frame"` — chỉ đặt trên issue `blocking` khi cách sửa đòi đổi `research.json`, `curriculum.json` hoặc `frame.md` mà tác giả lesson không tự sửa được trong bài.

**Phân loại.** Mọi vi phạm một quy tắc viết bằng chữ trong `principles.md`, `writing.md`, `platform.md`, `roles/05-lesson/` hoặc `frame.md` là `blocking`, bất kể category (chọn category đúng nhất, kể cả `style_or_wording`, `insufficient_description`, `other`), với điều kiện trích được đúng `rule_ref` và `location`. `minor` dành cho `tone_and_flow` (trừ xưng hô sai), bố cục sơ đồ, gợi ý không vi phạm quy tắc nào và không làm người học hiểu sai, làm sai hay đọc sai, hoặc issue không trích được `rule_ref` cụ thể.

Luôn là `blocking`:

- Xưng hô cấm theo `references/locales/<locale>.md` hoặc nhắc nhãn `"Part X, Lesson N"` / `"Part X, Bài N"` trỏ nhầm nội dung bài (phần ngữ nghĩa lint không bắt được). Các lỗi mã nội bộ trong chữ người học, nhãn ngoài `labels.json` và lỗi regex là `blocking` do `scripts/lesson-lint.mjs` chặn trước vòng review; reviewer không chấm lại.
- Lệch `frame.md` hoặc bài kề: tên file/module, kiểu, biến thể, chữ ký, chuỗi in ra, chỗ đặt định nghĩa; câu nói code ở "cuối Part X" mà bài đó đặt khác.
- Bài `code_exercise` thiếu trường `reinforces` hoặc là bước dựng tính năng thay vì củng cố mô hình tư duy; bài không dùng `frame.md` thì bỏ qua lỗi lệch `frame.md`.
- Khái niệm, cú pháp hoặc ký hiệu dùng mà chưa giải thích (gộp một issue, nêu từng tên).
- Khối code người học thấy không có kết quả chạy thật, hoặc kết quả chỉ đúng một hệ điều hành/phiên bản mà bài không nói; ví dụ trong tóm lược video không có verification.
- Bất kỳ dòng lỗi nào của `scripts/lesson-lint.mjs` ghi trong `verification/<lesson_id>.md`. Reviewer đọc kết quả đó, không tự chạy lại script.
- **Mục `common_errors` của bước `practice`:**
  - `blocking` (KHÔNG đặt `upstream`) khi: `checklist_items[i].common_errors` rỗng; thiếu dòng AI cuối hoặc dòng AI thiếu ý bắt buộc (sao chép nguyên văn thông báo lỗi cùng lệnh vừa chạy và phiên bản liên quan nếu có, bấm nút `"AI Summary"` trên bài, chọn công cụ AI rồi dán vào để hỏi); research có lỗi hay gặp có nguồn cho bước đó (`setup_steps[].steps[].common_errors` hoặc trong Lesson Context) mà bài không đưa vào; hoặc bài có lỗi tự bịa không có nguồn.
  - **KHÔNG** đánh `blocking` và **KHÔNG** đặt `upstream: "research"` khi một bước chỉ có dòng AI vì research không có nguồn lỗi cho bước đó (kể cả khi `setup_steps[].steps[].common_errors` là `[]`).
- Rò hậu trường nghiên cứu/kiểm chứng/bộ chấm vào chữ người học (như `verbatim`, `tài liệu đã đọc`, `according to the research doc`, `(trang tải không nêu...)`, `chỉ so khớp tập đáp án`, `Worked example` / `Lời giải mẫu` đầu `short_description` bài `article`, heading thô `## Mental Model` / `## Mô hình tư duy`) hoặc dùng cụm dịch sượng/bị cấm trong `references/locales/<locale>.md`: `style_or_wording`, `blocking`.

Category `blocking` hợp lệ gồm cả `factual_inaccuracy`, `wrong_source`, `wrong_answer`, `missing_safety_warning`, `outcome_mismatch`, `flow_violation`, `unsupported_platform_format`, `verification_mismatch` như trước; các category còn lại (`insufficient_description`, `style_or_wording`, `other`) là `blocking` khi vi phạm danh sách trên, `minor` khi không.

- `verification_mismatch`: kết quả trong bài khác output thật, hoặc bước được viết như đã chạy nhưng verification ghi `not_run`.
- **Kiểm chứng 2 tầng (`verification_mismatch`, `blocking`):** ở Tầng 1, `not_run` chỉ hợp lệ khi do `cm verify` ghi (ngôn ngữ chưa hỗ trợ, thiếu toolchain, không cài được package npm / tên package không hợp lệ, Rust crate ngoài, hoặc khối `illustrative`); writer hoặc reviewer tự đánh `not_run` cho kiểm tĩnh, khối có kết quả chạy thật nhưng gắn `illustrative`, khối `output` thiếu bước `tier: 2`, bài `article`/`practice` có đoạn mã tự biên dịch được mà gộp chung thành `not_run` ở Tầng 2, hoặc `not_run_reason` chỉ vì "cần cài package" ở Tầng 2 đều là `verification_mismatch`, `blocking`. Không dùng dòng `not_run` của khối `illustrative` làm căn cứ cho `verification: unverified`.
- `flow_violation`: bài dạy mở bằng định nghĩa hoặc lý thuyết; không giải quyết tình huống mở bài; nhắc chung chung về bài trước; dùng khái niệm chưa dạy mà không giải thích (gộp mọi khái niệm thiếu vào một issue, nêu tên từng khái niệm). Văn phong hoặc ví dụ chưa tối ưu chỉ là `style_or_wording`.
- `tone_and_flow` là `minor` (trừ xưng hô sai, luôn `blocking`), nhưng review phải nêu vị trí cụ thể và câu sửa mẫu cho mỗi đoạn không đạt, không chỉ ghi chung chung "văn khô".
- Với kiến thức nền hoặc hướng dẫn cốt lõi cần cho outcome, kiểm tra nghĩa người mới có thể hiểu từ câu và ngữ cảnh gần, kể cả tiêu đề, ví dụ, hình và đáp án. Khi phạm vi bị trình bày sai hoặc thiếu khiến phát biểu gây hiểu nhầm về bản chất và có bằng chứng: `factual_inaccuracy`, `blocking`, nêu nguồn và phản ví dụ liên quan. Ví dụ, đặc tính riêng của Ethereum không được dùng làm định nghĩa chung của smart contract; câu giới hạn rõ "trên Ethereum" có thể đúng trong phạm vi đó.
- Phát biểu cốt lõi chưa đủ nguồn để xác minh: ghi `unverified` trong `checks`, tạo issue `wrong_source`, `blocking`, nêu phát biểu, bằng chứng còn thiếu và yêu cầu bổ sung research; không khẳng định phát biểu sai chỉ vì thiếu nguồn. Phát biểu phụ thiếu nguồn: tạo issue yêu cầu bỏ hoặc bổ sung nguồn, không tự nâng thành lỗi thực tế, không để `unverified` ở review `pass`. Khi nguồn đã đọc chứng minh sai, dùng `factual_inaccuracy`, `blocking`.
- Lesson không phải video mà bắt người học xem video mới nắm được outcome: `blocking`.

Liệt kê mọi issue blocking trong một lần review. Khi nhận `previous_review`: kiểm từng issue blocking cũ đã được xử lý chưa; issue mới chỉ báo khi do bản sửa gây ra hoặc vòng trước bỏ sót, bắt đầu `problem` bằng "Mới ở vòng này:".

Để các vòng viết–review hội tụ: ở vòng 1, rà trọn một lượt toàn văn các tiêu chí hay sót (`lesson_flow` thuật ngữ/ký hiệu xuất hiện lần đầu, `factual_accuracy` nguồn của phát biểu, `verification` kết quả thật) để tránh vòng sau mới phát hiện lỗi đã có từ đầu. Ở vòng `N > 1`, tập trung xác minh lỗi cũ đã đóng và kiểm phần vừa sửa không phát sinh lỗi mới; chỉ báo issue mới ngoài phần vừa sửa nếu là sai sót thực tế hoặc vi phạm `blocking` làm người học hiểu sai hoặc làm sai.

## Output

`reviews/<lesson_id>.json`:

```json
{ "verdict": "pass|needs_fix",
  "checks": [{ "criterion": "factual_accuracy", "result": "ok|issue|unverified", "basis": "", "refs": [""], "verified_by": "tool|source|reasoning" }],
  "issues": [{ "location": "", "criterion": "", "problem": "", "fix": "", "category": "", "severity": "blocking|minor", "rule_ref": "file + câu rule (bắt buộc khi blocking)", "upstream": "research|curriculum|frame (tùy chọn)", "verified_by": "" }] }
```

`verdict` là `pass` khi không có issue blocking hợp lệ, không có check `unverified` (trừ ngoại lệ `verification` có `not_run` kèm lý do), và không có issue thuộc 5 criteria cốt lõi.
