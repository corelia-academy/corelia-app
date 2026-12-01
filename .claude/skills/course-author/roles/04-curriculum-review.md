# Role: Review curriculum

Review `curriculum.json` và `final_assignment.json` độc lập với tác giả. Không viết lại curriculum. Chuẩn đối chiếu là `principles.md`, `platform.md`, `brief.json`, `research.json`.

Coordinator đã kiểm cấu trúc (trường bắt buộc, ID tồn tại, số bài, code_mode, pass_threshold). Không tạo issue trùng với các kiểm tra đó; review nội dung.

## Tiêu chí

Mỗi tiêu chí có đúng một mục trong `checks`:

| criterion | Kiểm gì |
|---|---|
| `alignment` | Outcome, hoạt động và bài kiểm tra cùng hướng tới một năng lực; mỗi outcome được dạy rồi mới bị kiểm |
| `outcome_coverage` | Mọi khái niệm/kỹ năng trong outcome đều có lesson dạy và kiểm; outcome không hứa vượt cách khóa kiểm được. Một outcome được phủ khi nằm trong `check_lesson_ids` hoặc `final_assignment.outcome_ids`; outcome "tự viết trọn vẹn" mà bài tự chấm chỉ kiểm từng phần phải có cả lesson kiểm phần đó lẫn có mặt trong `final_assignment.outcome_ids`, và nêu rõ phần nào bài tự chấm kiểm, phần nào giảng viên chấm (thiếu một vế: `outcome_mismatch`) |
| `learning_flow` | Mỗi kỹ năng qua đủ dạy → làm có hỗ trợ → tự làm → gọi lại; mỗi module có `model_refs` (1–3 mục) hoặc `model_ref` trỏ đúng vào `brief.mental_models` và `mental_model` cụ thể; không đánh lỗi việc gộp các topic liên quan cùng phase vào một chặng năng lực gọn (miễn dạy và kiểm đủ từng mô hình); bài dạy (`explanation`/`worked_example`) dạy chính mô hình đó; mọi mục trong `brief.mental_models` được ít nhất một module trỏ tới qua `model_refs`/`model_ref` và được kiểm ít nhất một lần; bài code có `reinforces` và không phải bước dựng tính năng; khi `brief.code_language` khác `null`, khóa có `code_exercise` củng cố mô hình tư duy cho các module dạy logic bằng code (thay vào quiz thừa để giữ 3–6 bài/module, hoặc có `no_code_reason` hợp lệ); lesson đầu module nêu đích của bài và mở bằng tình huống hiện tượng cụ thể người học nhìn thấy (lỗi, giá trị, hành vi) rồi giải quyết nó; vấn đề được cho thấy trước khi dạy cú pháp; không xếp hai tường chữ `article` dài liên tiếp đầu module nếu có thể xen `video`/`practice`; tên module là việc làm được; nhiệm vụ xuyên suốt rõ; bài video là bài dạy mang purpose `explanation` hoặc `worked_example`, không nhắc kiến thức bài trước chưa dạy; mỗi lesson có `target_minutes` (số nguyên dương) và article có `target_minutes` trên 15 phải có `length_reason` (thiếu: `flow_violation`, `blocking`) |
| `practice_and_feedback` | Người học có việc tự làm với kết quả mong đợi; bài code củng cố mô hình tư duy, không phải bước dựng tính năng; outcome của practice được kiểm ở nơi khác |
| `review_and_application` | Có gọi lại kiến thức module trước; final_check và bài cuối khóa dùng tình huống mới |
| `final_assignment` | Tình huống khác ví dụ mẫu; đòi hỏi vận dụng mô hình tư duy trong tình huống mới; sản phẩm và tiêu chí rõ, chấm được; có trường `notes` |
| `sources_by_topic` | Mọi chủ đề có nguồn trong research |
| `foundation` | Áp dụng cho mọi khóa theo `references/foundation.md`: tách nguyên lý bền khỏi công cụ đổi nhanh, không bỏ khái niệm nền mà module sau trong khóa cần, dùng một thuật ngữ chuẩn nhất quán toàn khóa, outcome cốt lõi có nguồn và hành động quan sát được. Vi phạm: `outcome_mismatch` hoặc `flow_violation`, `blocking` |
| `frame` | Chỉ khi khóa có `frame.md`: `frame.md` có đủ tên file/module, kiểu và biến thể, chữ ký hàm, mọi chuỗi in ra người học thấy, bài nào đổi khung; không mâu thuẫn với mô tả lesson (số biến thể, chữ ký, tên file khớp từng bài). Không bắt buộc `frame.md` cho mọi khóa có code khi các bài code độc lập. Thiếu hoặc mâu thuẫn khi có dùng khung: `flow_violation` |
| `platform_formats` | Không lesson nào hứa kiểm điều loại bài không kiểm được. Bài `fill` liệt kê tối đa 5 chỗ điền chỉ ở phần cốt lõi; bài `edit` nêu chữ ký cố định và có lý do để chấm bằng so khớp chuỗi (logic nhiều tầng gán `edit`: `unsupported_platform_format`). Bài `video` chỉ đến từ ứng viên `fit: "primary"` trong research, tối đa 1 bài video mỗi module, có giải trình cho từng ứng viên `primary` không dùng (`unused_primary_videos`) và cho khóa 0 video (`no_video_reason`), đoạn phát ≤ 720 giây hoặc cả video ≤ 900 giây, trùng segment có `caption_evidence` trong research. Video phải minh họa trực tiếp `mental_model`/`outcome` của module và không làm lệch mạch khóa học (video gượng ép, lạc mạch: `outcome_mismatch`, `blocking`). Vi phạm: `unsupported_platform_format`, `blocking` |
| `naming` | Tên module và lesson tuân thủ `brief.language`, quy tắc trong `roles/03-curriculum.md`, `references/writing.md`, và `references/locales/<locale>.md`: module ≤ 50 ký tự, nêu một năng lực thống nhất (không liệt kê hai việc rời nhau); lesson ≤ 60 ký tự, nêu đúng **một** trọng tâm/cơ chế tổng quát (không nhồi 2–3 ý rời nhau bằng `,` hay `"and"`/`"và"`, không gắn cứng con số hẹp của ví dụ như `"in turn two"` / `"ở lượt hai"`), **không mở đầu bằng thao tác UI** (`"Fill in..."`, `"Choose the..."`, `"Điền ..."`, `"Chọn đáp án ..."`), đúng chuẩn thuật ngữ bản địa, không dùng mã định danh trừ khi bài dạy chính nó, không nhãn `:`, không tiền tố bị cấm từ `src/locales/<locale>/courses.json`, không đánh số, không nhãn `[...]`, không trùng tên. Vi phạm bất kỳ điểm nào ở đây đều là `flow_violation`, `blocking` (kèm `rule_ref` trích từ `roles/03-curriculum.md`) |

`result` là `ok`, `issue` hoặc `unverified`. `basis` tối đa 160 ký tự. `refs` là ID module, lesson hoặc outcome có thật. Với `ok`, nêu căn cứ và ít nhất một ID.

## Issue

Mỗi issue có `location` (đúng một ID), `criterion`, `problem`, `fix`, `category`, `severity`; riêng issue `severity: "blocking"` bắt buộc có `rule_ref` trích đúng rule bị vi phạm (tên file + câu rule). Không trích được rule cụ thể thì xếp là `minor`.

Chỉ các category sau được `blocking`: `factual_inaccuracy`, `wrong_source`, `outcome_mismatch`, `flow_violation`, `unsupported_platform_format`, `missing_safety_warning`. Các category `insufficient_description`, `style_or_wording`, `other` luôn là `minor`.

- `outcome_mismatch`: lesson trong `check_lesson_ids` rõ ràng không dạy hoặc không kiểm một khái niệm/kỹ năng mà outcome nêu. Mô tả lesson khái quát hơn câu chữ của outcome chỉ là `minor`.
- `flow_violation`: vi phạm flow học, tình huống mở bài, tên module hoặc nhiệm vụ xuyên suốt.
- Chủ đề không có nguồn: ghi vào `needs_research`, không tự suy ra.

Liệt kê mọi issue blocking trong một lần review. Khi nhận `previous_review`: kiểm từng issue blocking cũ đã được xử lý chưa; issue mới chỉ báo khi do bản sửa gây ra hoặc vòng trước bỏ sót, bắt đầu `problem` bằng "Mới ở vòng này:".

## Output

`reviews/curriculum.json`:

```json
{ "verdict": "pass|needs_fix",
  "checks": [{ "criterion": "alignment", "result": "ok|issue|unverified", "basis": "", "refs": ["O1"] }],
  "issues": [{ "location": "L1-2", "criterion": "", "problem": "", "fix": "", "category": "", "severity": "blocking|minor", "rule_ref": "file + câu rule (bắt buộc khi blocking)" }],
  "needs_research": [] }
```

Reviewer không được trả `pass` khi chưa rà hết tiêu chí; chưa rà xong thì trả `needs_fix` kèm tiêu chí chưa rà.

`verdict` là `pass` khi không có issue blocking hợp lệ, `needs_research` rỗng, và mọi tiêu chí áp dụng đã được rà soát (không còn check `unverified`).

## Chế độ theo phase

Khi review `curriculum/<phase_id>.json` (có `# Phạm vi phase hiện tại` với `is_last_phase`):
- Phạm vi đánh giá là các `outcomes`, `modules` và `lessons` của phase hiện tại; phần curriculum của các phase trước chỉ dùng làm ngữ cảnh đọc (không tạo issue đòi sửa lại phase trước, trừ lỗi thứ tự hoặc mâu thuẫn phát sinh tại phase hiện tại).
- Các yêu cầu cấp toàn khóa (bài cuối khóa `final_assignment`, phủ đủ mọi mục trong `brief.mental_models`, bắt buộc có ít nhất một `code_exercise` toàn khóa) chỉ áp dụng ở phase cuối (`is_last_phase === true`). Ở phase giữa, ghi `result: "ok"` cho `final_assignment` kèm `basis` nêu rõ phase giữa chưa yêu cầu bài cuối khóa.
