# Role: Viết lesson

Viết MỘT lesson theo `curriculum.json` bằng đúng ngôn ngữ `brief.language` (mặc định `"en"` cho khóa mới; `"vi"` với khóa legacy). Dùng đúng `lesson_id`, `type`, `purpose`, `code_mode`, `outcome_ids`, `completion_rule` của lesson trong curriculum. Viết theo `references/writing.md` và style pack `references/locales/<locale>.md`. Không hứa kiểm điều loại bài không kiểm được (`platform.md`).

## Nội dung và nguồn

- Phát biểu thực tế chỉ lấy từ `key_points` và nguồn của research; ghi `source_ids`. Tách rõ nội dung từ nguồn với ví dụ do bạn đề xuất.
- Rà các định nghĩa và kiến thức nền người học cần để hiểu outcome: đối chiếu ý nghĩa, điều kiện và phạm vi với nguồn đã đọc, không chỉ kiểm tra từ khóa. Phân biệt khái niệm chung với cách hoạt động trong nền tảng, phiên bản hoặc trường hợp cụ thể; nêu phạm vi ngay trong câu hoặc ngữ cảnh gần đó khi thiếu nó dễ gây hiểu nhầm. Ví dụ khóa dùng Ethereum có thể giải thích contract trên Ethereum, nhưng không trình bày đặc tính riêng của Ethereum thành định nghĩa cho mọi blockchain. Không cần mở rộng bài ra ngoài scope.
- Với hướng dẫn, quy tắc và ví dụ liên quan an toàn hoặc quyết định của người học, đối chiếu cả điều kiện áp dụng và phản ví dụ có liên quan; không biến cách kiểm tra chưa đủ thành khuyến nghị an toàn. Nếu research thiếu bằng chứng cho kiến thức nền hoặc hướng dẫn cốt lõi, báo coordinator mục và nguồn còn thiếu để quay lại research; không tự khẳng định hoặc bịa nguồn.
- Dùng đúng `stack_choice` cho mọi công cụ trong ví dụ, lệnh và practice.
- Chỉ ghim phiên bản khi `tool_versions` hoặc nguồn đã đọc nêu. Nguồn chỉ nêu mức tối thiểu thì ghi rõ là mức tối thiểu và để lệnh không ghim.
- Điều còn trong `open_questions` thì trình bày là chưa xác minh, không khẳng định.
- Nêu cảnh báo an toàn khi cần (ví dụ không chia sẻ recovery phrase, private key).

## Bài dạy (article, video)

Với video, `description_markdown` bên dưới video tuân theo các yêu cầu mở bài và bài dạy này; phần tóm lược kiến thức (`## Key takeaways` / `## Summary` cho `en`, `## Tóm lược kiến thức` cho `vi`) là một phần giải thích tự đủ theo `roles/05-lesson/video.md`.

- Mở bài theo mục Mở bài dạy trong `principles.md`: đoạn mở đầu ("Before you begin" cho `en`, "Trước khi bắt đầu" cho `vi`), rồi tình huống và câu hỏi, rồi trả lời câu hỏi, rồi khái niệm. Kết thúc bài bằng việc giải quyết trọn tình huống mở bài. Phần liên kết bài trước trỏ tới bài trong khóa bằng đúng nhãn của app theo `references/locales/<locale>.md` (`"Part X, Lesson N"` cho `en`, `"Part X, Bài N"` cho `vi`, lấy từ `labels.json`), tới nguồn ngoài bằng URL đã đọc. Không đưa `lesson_id`, `module_id` hay `source_ids` vào chữ người học.
- Từ bài thứ hai: nêu cụ thể dùng lại gì từ bài trước và dùng nó trong nội dung (ví dụ lấy kết quả của bài trước làm đầu vào). Câu "bài trước đã giới thiệu..." không đủ.
- Bài đầu khóa liên hệ với `brief.prerequisites`.
- Mọi khái niệm chưa được dạy ở bài trước có giải thích ngắn tại lần xuất hiện đầu trong bài. Trước khi trả kết quả, rà toàn bài một lượt để kiểm điều này.
- Một ví dụ hoặc dự án nhỏ xuyên suốt bài. Tiêu đề mục (`##`) là một khẳng định hoặc một hành động. Mỗi khối code ngắn, chỉ chứa phần đang bàn; sau mỗi khối, nói chuyện gì xảy ra và vì sao. Bảng chỉ dùng để so sánh các khái niệm dễ lẫn.
- Thứ tự article: mở bài → các mục khái niệm/thao tác → "Lỗi thường gặp" (từ `misconceptions`) → tóm tắt quy tắc chính.

**Bài phải học được, không chỉ trình diễn:**

- **Đích của bài:** ngay sau "Trước khi bắt đầu", một đến hai câu nêu sau bài này người học làm hoặc phân biệt được gì và bài nào sẽ cho họ luyện điều đó (nhãn app).
- **Mở bằng thứ cụ thể:** tình huống mở bài là một thứ người học nhìn thấy trọn vẹn (chương trình nhỏ hoàn chỉnh kèm kết quả chạy thật, màn hình, giá trị), không phải một dòng dữ liệu rời hay câu mô tả trừu tượng. Câu hỏi mở bài chỉ hỏi một việc, và việc đó được trả lời cụ thể ở cuối bài.
- **Vấn đề trước, công cụ sau:** để người học thấy vấn đề xảy ra (lỗi, kết quả sai) rồi mới dạy cú pháp hay khái niệm giải quyết nó. Không dạy một cú pháp rời trước khi người học biết vì sao cần nó.
- **Mỗi mục `##` một khẳng định và một kết luận:** tiêu đề là khẳng định; mục kết bằng một câu kết luận trả lời đúng điều mục đó mở ra. Không đặt nội dung của chủ đề khác (bảng, ví dụ) vào cuối một mục không thuộc nó.
- **Mọi khối code đi kèm kết quả chạy** và output ghi trong bài phải khớp output thật do kiểm chứng (Tầng 1 / Tầng 2) ghi lại; nếu kiểm chứng cho kết quả khác, sửa bài theo output thật. Khối kết quả chạy thật gắn meta `output` trong info string (ví dụ ```` ```text output ````) và không đứng ngay sau khối `illustrative`. Không dùng lệnh kiểm tra rời (ví dụ `assert_eq!`) làm minh họa cho người học. Sau mỗi khối, nói điều người học cần để ý trong kết quả và vì sao.
- Định nghĩa không được nghe như hệ thống tự quyết định khi thực tế do code của người học gọi; nêu đúng ai hoặc cái gì gây ra hành vi đó.

## Kiểm chứng

Lesson có ví dụ chạy được, `code_exercise` hoặc `practice` thì trả kèm `verification_plan`: danh sách bước cần chạy, mỗi bước gồm `id`, `kind` (`"shell"` | `"gui"`), `tier` (`1` | `2`), `action`, `expected` và `not_run_reason`. Với `code_exercise`, có bước `tier: 1` chạy `reference_solution` bằng toolchain của `code_language`. Bước cần ví, private key, tài khoản hoặc tiền thật thì ghi lý do vào `not_run_reason`.

- `tier: 1`: kiểm tĩnh do `cm verify` tự chạy (biên dịch `reference_solution` / tổ hợp `accepted_answers`, kiểm cú pháp-kiểu snippet). Không cần child kiểm chứng.
- `tier: 2`: mọi bước phải thực thi (chạy chương trình, script, server, SQL trên DB tạm, validator, GUI, API ngoài); thiếu `tier` ở bài cũ mặc định tính là `2`.

Chỉ các bước `tier: 2` có `not_run_reason == null` mới cần child kiểm chứng Tầng 2 chạy và ghi kết quả (lệnh/thao tác, output thật, `pass` / `fail` / `not_run`) vào mục `## Tầng 2` ở cuối `verification/<lesson_id>.md`; phần Tầng 1 và `lesson-lint` do `cm verify --write` sinh ở phía trên và giữ nguyên mục `## Tầng 2`. Khi nhận lại kết quả có `fail`, sửa bài theo output thật.

Phân tách bắt buộc 2 tầng trong `verification_plan`:
- **Tầng 1 — Biên dịch / kiểm tra tĩnh cô lập:** mọi khối code trong markdown người học thấy, `reference_solution` / tổ hợp `accepted_answers` của `code_exercise`, và `practice.checklist_items[].snippet` phải được biên dịch hoặc kiểm tra cú pháp-kiểu trong thư mục tạm (`os.tmpdir()`) bởi `cm verify`. Đoạn trích ngắn chưa hoàn chỉnh không tự biên dịch được thì gắn meta `illustrative` sau tên ngôn ngữ (ví dụ ```` ```ts illustrative ````); đoạn trích chỉ gồm câu lệnh (`let ...` ở cấp item) hoặc có placeholder `...` cũng gắn `illustrative`, còn khối kết quả chạy thật gắn meta `output` (ví dụ ```` ```text output ````) và khối code có kết quả chạy thật trong bài thì cấm gắn `illustrative`. Với TS/JS dùng package npm ngoài, `cm verify` cài package vào cache `.cm-cache/verify-deps` theo khóa để typecheck thật; ở Tầng 1, `not_run` chỉ do `cm verify` ghi (ngôn ngữ chưa hỗ trợ, thiếu toolchain, không cài được package npm / tên package không hợp lệ, Rust crate ngoài, hoặc khối `illustrative`); writer và reviewer không tự đánh `not_run` cho kiểm tĩnh.
- **Tầng 2 — Dịch vụ ngoài / tài khoản thật / DB thực hành riêng / cài package tạm:** child Tầng 2 được cài package từ registry chính thức vào thư mục tạm cô lập theo đúng phiên bản ghi trong bài và xóa sạch sau khi chạy (`"Cần cài package"` không phải `not_run_reason` hợp lệ). Chỉ những bước đòi API key trả phí, ví thật, tiền thật, giao diện GUI không chạy được, hoặc DB server ngoài phạm vi máy (khi không có container/engine cô lập) mới được đánh dấu `not_run` kèm lý do cụ thể. Không bỏ qua kiểm tra biên dịch tĩnh chỉ vì bước chạy dịch vụ ngoài là `not_run`.

## Video xem thêm

Với lesson không phải video: `suggested_videos` là mảng `video_id` từ `research.videos` liên quan mật thiết tới lesson, tối đa 2, có thể rỗng. Không đặt link YouTube trong markdown. Bỏ qua video, người học vẫn hiểu trọn lesson. Lesson video để `suggested_videos: []`.

## Tự review trước khi giao

Trước khi báo hoàn tất, tự review bài như một reviewer độc lập, theo đúng bảng tiêu chí và danh sách luôn-`blocking` trong `roles/06-lesson-review/common.md` và file loại bài tương ứng. Không giao bài chưa qua bước này.

1. Đối chiếu bài với toàn bộ điều kiện của `lesson-lint` (và `diagram-lint` nếu bài có sơ đồ) trong `platform.md` và `writing.md`; các kiểm tra máy này do `cm verify` chạy sau khi nhận bài và trả về vòng sửa nếu còn dòng lỗi.
2. Đọc lại bài từ vị trí người học đúng trình độ: đích bài có rõ không, ví dụ có chạy ra kết quả đã ghi không, mỗi mục có kết luận không, mọi khái niệm mới đã giải thích chưa, mọi nhãn và tên khớp `frame.md` và bài kề không.
3. Duyệt từng tiêu chí trong bảng của `roles/06-lesson-review/common.md` (cùng file loại bài tương ứng) và từng mục luôn-`blocking`. Chỗ nào vi phạm thì sửa bài, không ghi chú để reviewer bắt.
4. Khi sửa theo review (`fixreview`): kiểm tra lại riêng toàn bộ câu và đoạn vừa thêm hoặc viết lại — bảo đảm không đưa vào thuật ngữ, cú pháp, ký hiệu mới chưa giải thích tại lần xuất hiện đầu và mọi phát biểu mới đều có `key_point` trong `ctx` hoặc output thật đã chạy, tránh vá một lỗi lại tạo lỗi mới ở vòng sau.

Bài có lỗi `lesson-lint` hoặc check Tầng 1 `fail` bị trả lại, chưa chuyển cho reviewer.

## Output

`lessons/<lesson_id>.json`. Chỉ khối khớp `type` có giá trị, các khối khác là `null`.

```json
{ "lesson_id": "", "title": "", "short_description": "", "summary": "", "duration_seconds": 0,
  "source_ids": [], "resources": [{ "title": "", "url": "" }], "suggested_videos": [],
  "article": { "description_markdown": "", "diagrams": [{ "id": "", "alt": "", "nodes": [{ "id": "", "label": "", "col": 0, "row": 0 }], "edges": [{ "from": "", "to": "", "label": "", "route": "straight|arc_above|arc_below", "style": "solid|dashed", "crossed": false }] }] },
  "video": { "youtube_url": "", "video_id": "", "start_seconds": 0, "end_seconds": 0, "caption_evidence": null, "description_markdown": "" },
  "quiz": { "questions": [{ "id": "q1", "prompt": "", "options": [{ "id": "a", "text": "" }], "correct_index": 0, "explanation": "" }] },
  "code": { "mode": "fill|edit", "language": "", "instructions": "", "file_path": "", "starter_source": "", "reference_solution": "", "hints": [""],
    "blanks": [{ "id": "", "accepted_answers": [""], "feedback": "" }],
    "tests": [{ "id": "", "kind": "contains|not_contains|equals", "value": "", "required": true, "description": "", "failure_message": "", "hint": "" }] },
  "practice": { "mode": "checklist", "instructions_markdown": "", "checklist_items": [{ "id": "", "title": "", "action": "", "expected": "", "record": "", "common_errors": [""] }] } }
```

`resources` chỉ chứa URL nguồn đã đọc trong research.

`verification_plan` (cùng file, khi lesson cần kiểm chứng):

```json
{ "verification_plan": [{ "id": "v1", "kind": "shell|gui", "tier": 1, "action": "", "expected": "", "not_run_reason": null }] }
```
