// Bộ lọc máy móc cho lesson. Chạy: node lesson-lint.mjs <thư-mục-khóa> [lesson_id ...]
// Không có lesson_id thì kiểm mọi lesson trong lessons/. Thoát mã 1 và in từng dòng "id: luật: chi tiết" khi có lỗi.
import fs from "node:fs";
import path from "node:path";
import {
  computeLessonNeedsRun,
  extractMarkdownCodeBlocks,
  extractVisibleMarkdownFields,
} from "./code-blocks.mjs";
import { normalizeContentLocale } from "./labels-lib.mjs";

const UNMARKED_OUTPUT_LANGS = new Set(["text", "console", "plaintext", "output", "shell-session"]);

const INTERNAL_LEAK_REGEX = /\bverbatim\b|tài\s+liệu(?:\s+[\p{L}\p{N}_-]+){0,4}\s+đã\s+đọc|đã\s+đọc\s+ở\s+bài|\([^)]*(?:không\s+nêu|không\s+đề\s+cập)[^)]*\)|chỉ\s+so\s+khớp[^.\n]{0,80}tập\s+đáp\s+án|không\s+biên\s+dịch[^.\n]{0,60}trong\s+trình\s+duyệt/iu;
const BANNED_TERM_REGEX = /(?<![\p{L}\p{N}_])(?:mô\s+hình\s+ngôn\s+ngữ(?:\s+lớn)?|lời\s+gọi\s+(?:API|Responses\s+API|Messages\s+API|OpenAI|SDK)|yêu\s+cầu\s+sinh\s+văn\s+bản|duyệt\s+mù|gửi\s+lên\s+mô\s+hình|máy\s+chủ\s+mô\s+hình|mô\s+hình\s+(?:quên|trả\s+lời|sinh\s+chữ|dự\s+đoán|tự\s+nhớ))(?![\p{L}\p{N}_])/iu;
const QUIZ_PROMPT_CITATION_REGEX = /(?:như\s+trong\s+tài\s+liệu|tương\s+tự\s+trường\s+hợp\s+tài\s+liệu|theo\s+tài\s+liệu\s+(?:thuật\s+ngữ|chính\s+thức|của\s+))/iu;
const FILL_FORMULA_DICTATION_REGEX = /lấy\s+`?[a-zA-Z_][\w.]*`?\s+(?:nhân|chia|cộng|trừ)\s+`?[a-zA-Z_][\w.]*`?\s+(?:rồi|và)\s+(?:cộng|trừ|nhân|chia)/iu;

const EN_INTERNAL_LEAK_REGEX = /\bverbatim\b|according\s+to\s+the\s+research\s+doc(?:ument)?s?|source\s+(?:page|doc(?:ument)?s?)\s+do(?:es)?\s+not\s+mention|only\s+checks?\s+(?:an?\s+)?exact\s+string\s+match|does\s+not\s+compile\s+in\s+the\s+browser/i;
const EN_QUIZ_PROMPT_CITATION_REGEX = /(?:as\s+stated\s+in\s+the\s+(?:docs|documentation)|according\s+to\s+the\s+official\s+glossary|per\s+the\s+research\s+notes)/i;
const EN_FILL_FORMULA_DICTATION_REGEX = /(?:multiply|divide|add|subtract)\s+`?[a-zA-Z_][\w.]*`?\s+(?:by|and|with|from|to)\s+`?[a-zA-Z_][\w.]*`?\s+(?:then|and)\s+(?:add|subtract|multiply|divide)/i;

const TWO_PRODUCT_SUM_REGEX = /^\(?\s*([a-zA-Z_][\w.]*)\s*\*\s*([a-zA-Z_][\w.]*)\s*\)?\s*\+\s*\(?\s*([a-zA-Z_][\w.]*)\s*\*\s*([a-zA-Z_][\w.]*)\s*\)?$/;
const normExpr = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

function isValidTier2NotRunReason(reason) {
  const r = reason.trim().toLowerCase();
  if (!r) return false;
  if (
    /(?:cần|thiếu|phải)\s*cài\s*(?:package|gói|thư viện|npm|crate|dependency)/i.test(r) ||
    /(?:need|require|missing)s?\s+(?:to\s+)?install(?:ing)?\s+(?:package|npm|crate|dependency|dependencies|library)/i.test(r)
  ) {
    return false;
  }
  return (
    /\bapi[\s_-]*key\b|khóa api|key trả phí|tài khoản trả phí|tài khoản thật|dịch vụ trả phí|trả phí|paid\s+(?:account|service|api|key)|live\s+api/i.test(r) ||
    /ví\s*(?:thật|testnet|mainnet)|tiền\s*thật|private\s*key|khóa\s*riêng|seed\s*phrase|recovery\s*phrase|mainnet|real\s+(?:wallet|funds|money)/i.test(r) ||
    /\bgui\b|giao diện(?:\s*(?:đồ họa|người dùng|trình duyệt))?|trình duyệt|\bide\b|\bbrowser\b|desktop\s+ui/i.test(r) ||
    /\bdb\b\s*(?:server\s*)?ngoài|database\s*ngoài|máy chủ\s*db\s*ngoài|cơ sở dữ liệu ngoài|postgres(?:ql)?\s*ngoài|remote\s*db|external\s+(?:db|database|postgres)/i.test(r)
  );
}

const WORDS_PER_MINUTE = 200;
const LENGTH_TOLERANCE = 1.3;
const ACTION_MAX = 300; // practice.action là lời dẫn; mã dài nằm trong snippet

const dir = path.resolve(process.argv[2] ?? ".");
const only = process.argv.slice(3);
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));

let brief = null;
const briefPath = path.join(dir, "brief.json");
if (fs.existsSync(briefPath)) {
  try {
    brief = readJson(briefPath);
  } catch {}
}
const courseLocale = normalizeContentLocale(brief?.language, "vi");

let curriculum = null;
const currPath = path.join(dir, "curriculum.json");
if (fs.existsSync(currPath)) {
  try {
    curriculum = readJson(currPath);
  } catch {}
}

const targetMinutesMap = new Map();
const curriculumLessonsById = new Map();
if (curriculum?.modules) {
  for (const m of curriculum.modules) {
    for (const l of m.lessons ?? []) {
      if (l.lesson_id) {
        curriculumLessonsById.set(l.lesson_id, l);
        if (typeof l.target_minutes === "number" && l.target_minutes > 0) {
          targetMinutesMap.set(l.lesson_id, l.target_minutes);
        }
      }
    }
  }
}

let research = null;
const resPath = path.join(dir, "research.json");
if (fs.existsSync(resPath)) {
  try {
    research = readJson(resPath);
  } catch (err) {
    console.log(`research.json không đọc được: ${err.message}`);
    process.exit(1);
  }
}
const researchVideosById = new Map((research?.videos ?? []).map((v) => [v.video_id, v]));

const labels = fs.existsSync(path.join(dir, "labels.json")) ? readJson(path.join(dir, "labels.json")) : null;
if (labels && (!labels.lessons || typeof labels.lessons !== "object" || Array.isArray(labels.lessons))) {
  console.log("labels.json sai định dạng: thiếu trường lessons hoặc lessons không phải object");
  process.exit(1);
}
const validLabels = labels ? new Set(Object.values(labels.lessons)) : null;
const lessonsDir = path.join(dir, "lessons");
if (!fs.existsSync(lessonsDir)) {
  console.log(`lessons: thư-mục: không tìm thấy thư mục lessons tại ${lessonsDir}`);
  process.exit(1);
}
const ids = only.length ? only : fs.readdirSync(lessonsDir).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, ""));

function levenshtein(a, b) {
  const m = a.length, n = b.length;
  const d = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) d[i][0] = i;
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
    }
  }
  return d[m][n];
}

const framePath = path.join(dir, "frame.md");
let frameStrings = [];
if (fs.existsSync(framePath)) {
  try {
    const frameContent = fs.readFileSync(framePath, "utf8");
    frameStrings = [...frameContent.matchAll(/"([^"\n]+)"/g)]
      .map((m) => m[1].trim())
      .filter((s) => s.length >= 6);
  } catch {}
}

const stripCode = (s) => s.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
const problems = [];
const add = (id, rule, detail) => problems.push(`${id}: ${rule}: ${detail}`);
// Cảnh báo không chặn: in ra stderr, không đổi mã thoát, không lẫn với dòng lỗi "<id>: ..." trên stdout.
const warnings = [];
const warn = (id, rule, detail) => warnings.push(`cảnh báo ${id}: ${rule}: ${detail}`);

function visibleTexts(rec) {
  const out = [];
  const push = (where, v) => { if (typeof v === "string" && v.trim()) out.push([where, v]); };
  push("short_description", rec.short_description);
  push("summary", rec.summary);
  push("article", rec.article?.description_markdown);
  (rec.article?.diagrams ?? []).forEach((d, i) => { push(`diagrams[${i}].alt`, d.alt); (d.nodes ?? []).forEach((n) => push(`diagrams[${i}].node`, n.label)); (d.edges ?? []).forEach((e) => push(`diagrams[${i}].edge`, e.label)); });
  push("video", rec.video?.description_markdown);
  (rec.quiz?.questions ?? []).forEach((q, i) => { push(`quiz.q${i + 1}.prompt`, q.prompt); push(`quiz.q${i + 1}.explanation`, q.explanation); (q.options ?? []).forEach((o) => push(`quiz.q${i + 1}.option`, o.text)); });
  push("practice.instructions", rec.practice?.instructions_markdown);
  (rec.practice?.checklist_items ?? []).forEach((s, i) => { for (const k of ["title", "action", "expected", "record"]) push(`practice.p${i + 1}.${k}`, s[k]); (s.common_errors ?? []).forEach((e) => push(`practice.p${i + 1}.common_error`, e)); });
  push("code.instructions", rec.code?.instructions);
  (rec.code?.hints ?? []).forEach((h) => push("code.hint", h));
  (rec.code?.blanks ?? []).forEach((b) => push(`code.blank.${b.id}.feedback`, b.feedback));
  (rec.code?.tests ?? []).forEach((t, i) => {
    push(`code.test.${t?.id || i + 1}.description`, t?.description);
    push(`code.test.${t?.id || i + 1}.failure_message`, t?.failure_message);
    push(`code.test.${t?.id || i + 1}.hint`, t?.hint);
  });
  (rec.resources ?? []).forEach((r, i) => push(`resources[${i}].title`, r?.title));
  return out;
}

for (const id of ids) {
  const file = path.join(dir, "lessons", `${id}.json`);
  if (!fs.existsSync(file)) { add(id, "thiếu-file", file); continue; }
  const rec = readJson(file);
  const curLesson = curriculumLessonsById.get(id);
  if (curLesson && curLesson.title) {
    if (!rec.title || !rec.title.trim()) {
      add(id, "khớp-tiêu-đề", "lesson thiếu trường title hoặc title rỗng");
    } else if (rec.title.trim() !== curLesson.title.trim()) {
      add(id, "khớp-tiêu-đề", `tiêu đề lesson "${rec.title}" không khớp với curriculum "${curLesson.title}"`);
    }
  }
  for (const [where, raw] of visibleTexts(rec)) {
    const t = stripCode(raw);
    const internal = t.match(/\b(?:L\d+-\d+|M\d+|S\d{2})\b/);
    if (internal) add(id, "mã-nội-bộ", `${where}: "${internal[0]}"`);

    if (courseLocale === "vi") {
      // "ta" và "chúng ta" tương đương (writing.md, mục Giọng văn); chỉ chặn đại từ tự xưng ("mày", "m" do reviewer kiểm ngữ nghĩa).
      const pron = t.match(/(?<![\p{L}\p{N}])(?:Mình|mình (?:sẽ|thử|cùng|đã)|tôi|chúng tôi|các em)(?![\p{L}\p{N}])/u);
      if (pron) add(id, "xưng-hô", `${where}: "${pron[0].trim()}" (dùng bạn/chúng ta/ta/hãy)`);

      // W-14: Mọi "Bài N" trong chữ người học thấy phải thuộc một trong hai dạng chuẩn (chữ cái Part viết hoa thật):
      // Dạng 1: "Part X, Bài N" (X có thể nhiều ký tự: A..Z, AA, AB...)
      // Dạng 2: "Part X (Bài N, Bài M...)"
      const groupRanges = [];
      const groupRegex = /\b[Pp]art\s+[A-Z]+\s*\([^)]+\)/g;
      let gMatch;
      while ((gMatch = groupRegex.exec(t)) !== null) {
        groupRanges.push([gMatch.index, gMatch.index + gMatch[0].length]);
      }

      const lessonRegex = /\b[Bb]ài\s+\d+\b/g;
      let lMatch;
      while ((lMatch = lessonRegex.exec(t)) !== null) {
        const mIndex = lMatch.index;
        const mLen = lMatch[0].length;
        const prefix = t.slice(0, mIndex);
        const isSingleFormat = /\b[Pp]art\s+[A-Z]+\s*,\s*$/.test(prefix);
        const isGroupFormat = groupRanges.some(([start, end]) => mIndex >= start && mIndex + mLen <= end);

        if (!isSingleFormat && !isGroupFormat) {
          add(id, "nhãn-bài", `${where}: "${lMatch[0]}" tham chiếu bài ngoài dạng chuẩn (cần dùng "Part X, Bài N" hoặc "Part X (Bài N, Bài M...)")`);
        }
      }

      if (validLabels) for (const m of t.matchAll(/Part [A-Z]+, Bài \d+/g)) if (!validLabels.has(m[0])) add(id, "nhãn-bài", `${where}: "${m[0]}" không có trong labels.json`);

      const ungroupedSamePart = t.match(/\bPart\s+([A-Z]+),\s*Bài\s+\d+(?:\s*(?:,|và|hoặc|&|\/)\s*Part\s+\1,\s*Bài\s+\d+)+/g);
      if (ungroupedSamePart) {
        for (const m of ungroupedSamePart) {
          add(id, "nhãn-bài", `${where}: "${m}" lặp cùng Part (gộp thành "Part X (Bài N, Bài M...)")`);
        }
      }

      const leak = t.match(INTERNAL_LEAK_REGEX);
      if (leak) add(id, "rò-nội-bộ", `${where}: "${leak[0]}" (không đưa ghi chú quy trình nghiên cứu/bộ chấm vào chữ người học)`);

      const badTerm = t.match(BANNED_TERM_REGEX);
      if (badTerm) add(id, "thuật-ngữ", `${where}: "${badTerm[0]}" (dùng thuật ngữ kỹ sư chuẩn theo writing.md, tránh dịch cứng)`);

      if (rec.article && where === "short_description" && /^Lời\s+giải\s+mẫu\b/iu.test(t.trim())) {
        add(id, "nhãn-khung-nội-bộ", `short_description: không dùng nhãn nội bộ "Lời giải mẫu" cho bài article`);
      }
      if (rec.article && where === "article" && /^##\s+Mô\s+hình\s+tư\s+duy\b/im.test(t)) {
        add(id, "nhãn-khung-nội-bộ", `article: không dùng tiêu đề khung sư phạm thô "## Mô hình tư duy"`);
      }
      if (/^quiz\.q\d+\.prompt$/.test(where) && QUIZ_PROMPT_CITATION_REGEX.test(t)) {
        add(id, "quiz-trích-nguồn", `${where}: không chèn dẫn chứng tài liệu nghiên cứu vào đề câu hỏi quiz (đưa vào explanation nếu cần)`);
      }
    } else if (courseLocale === "en") {
      const groupRanges = [];
      const groupRegex = /\b[Pp]art\s+[A-Z]+\s*\([^)]+\)/g;
      let gMatch;
      while ((gMatch = groupRegex.exec(t)) !== null) {
        groupRanges.push([gMatch.index, gMatch.index + gMatch[0].length]);
      }

      const lessonRegex = /\b[Ll]esson\s+\d+\b/g;
      let lMatch;
      while ((lMatch = lessonRegex.exec(t)) !== null) {
        const mIndex = lMatch.index;
        const mLen = lMatch[0].length;
        const prefix = t.slice(0, mIndex);
        const isSingleFormat = /\b[Pp]art\s+[A-Z]+\s*,\s*$/.test(prefix);
        const isGroupFormat = groupRanges.some(([start, end]) => mIndex >= start && mIndex + mLen <= end);

        if (!isSingleFormat && !isGroupFormat) {
          add(id, "nhãn-bài", `${where}: "${lMatch[0]}" must use app label format ("Part X, Lesson N" or "Part X (Lesson N, Lesson M...)")`);
        }
      }

      if (validLabels) for (const m of t.matchAll(/Part [A-Z]+, Lesson \d+/g)) if (!validLabels.has(m[0])) add(id, "nhãn-bài", `${where}: "${m[0]}" missing from labels.json`);

      const ungroupedSamePart = t.match(/\bPart\s+([A-Z]+),\s*Lesson\s+\d+(?:\s*(?:,|and|or|&|\/)\s*Part\s+\1,\s*Lesson\s+\d+)+/g);
      if (ungroupedSamePart) {
        for (const m of ungroupedSamePart) {
          add(id, "nhãn-bài", `${where}: "${m}" repeats the same Part (group as "Part X (Lesson N, Lesson M...)")`);
        }
      }

      const leak = t.match(EN_INTERNAL_LEAK_REGEX);
      if (leak) add(id, "rò-nội-bộ", `${where}: "${leak[0]}" (do not leak research/grader notes into learner text)`);

      if (rec.article && where === "short_description" && /^Worked\s+example\b/i.test(t.trim())) {
        add(id, "nhãn-khung-nội-bộ", `short_description: do not start article short_description with scaffolding label "Worked example"`);
      }
      if (rec.article && where === "article" && /^##\s+Mental\s+[Mm]odel\b/m.test(t)) {
        add(id, "nhãn-khung-nội-bộ", `article: do not use raw pedagogical heading "## Mental Model"`);
      }
      if (/^quiz\.q\d+\.prompt$/.test(where) && EN_QUIZ_PROMPT_CITATION_REGEX.test(t)) {
        add(id, "quiz-trích-nguồn", `${where}: do not cite research docs inside quiz prompt (put citations in explanation if needed)`);
      }
    }
  }

  const md = rec.article?.description_markdown ?? "";
  if (rec.article) {
    const textWithoutCode = stripCode(md);
    const wordCount = textWithoutCode.trim().split(/\s+/).filter(Boolean).length;
    const purpose = curLesson?.purpose;
    const softWordCap = purpose === "explanation" ? 1400 : purpose === "worked_example" ? 1300 : 1600;
    if (wordCount > softWordCap) {
      warn(id, "mật-độ-bài", `${wordCount} từ văn xuôi (vượt trần mềm ${softWordCap} cho ${purpose ?? "article"}; rà cắt phần lặp ý)`);
    }

    const targetMins = targetMinutesMap.get(id);
    if (typeof targetMins === "number" && targetMins > 0) {
      const estMinutes = wordCount / WORDS_PER_MINUTE;
      if (estMinutes > targetMins * LENGTH_TOLERANCE) {
        add(id, "độ-dài", `ước tính ${Math.round(estMinutes)} phút (${wordCount} từ, vượt target_minutes ${targetMins} × ${LENGTH_TOLERANCE})`);
      }
    }

    const refs = [...md.matchAll(/\(diagram:([^)]+)\)/g)].map((m) => m[1]);
    const have = (rec.article.diagrams ?? []).map((d) => d.id);
    for (const r of refs) if (!have.includes(r)) add(id, "sơ-đồ", `tham chiếu ${r} không có trong diagrams`);
    for (const h of have) if (refs.filter((r) => r === h).length !== 1) add(id, "sơ-đồ", `${h} phải được tham chiếu đúng một lần`);
  }

  if (rec.video) {
    const currLesson = curriculumLessonsById.get(id);
    if (currLesson) {
      if (currLesson.type !== "video") {
        add(id, "khớp-curriculum", `lesson có video nhưng curriculum quy định type "${currLesson.type}"`);
      } else {
        if (currLesson.video_id != null && rec.video.video_id !== currLesson.video_id) {
          add(id, "khớp-curriculum", `video_id "${rec.video.video_id}" không khớp video_id "${currLesson.video_id}" trong curriculum`);
        }
        if (currLesson.start_seconds != null && rec.video.start_seconds !== currLesson.start_seconds) {
          add(id, "khớp-curriculum", `start_seconds ${rec.video.start_seconds} không khớp start_seconds ${currLesson.start_seconds} trong curriculum`);
        }
        if (currLesson.end_seconds != null && rec.video.end_seconds !== currLesson.end_seconds) {
          add(id, "khớp-curriculum", `end_seconds ${rec.video.end_seconds} không khớp end_seconds ${currLesson.end_seconds} trong curriculum`);
        }
      }
    }

    const targetMins = targetMinutesMap.get(id);
    if (typeof targetMins === "number" && targetMins > 0) {
      const vMd = rec.video.description_markdown ?? rec.article?.description_markdown ?? "";
      const textWithoutCode = stripCode(vMd);
      const wordCount = textWithoutCode.trim().split(/\s+/).filter(Boolean).length;
      const readingMinutes = wordCount / WORDS_PER_MINUTE;
      let playbackSeconds = 0;
      let hasPlaybackDuration = false;

      const isWholeVideo = (rec.video.start_seconds === 0 && rec.video.end_seconds === 0);
      if (isWholeVideo) {
        const vCand = researchVideosById.get(rec.video.video_id);
        if (vCand && typeof vCand.duration_seconds === "number" && vCand.duration_seconds > 0) {
          playbackSeconds = vCand.duration_seconds;
          hasPlaybackDuration = true;
        } else {
          add(id, "thời-lượng-video", `phát cả video (0/0) nhưng không tìm thấy duration_seconds hợp lệ cho video "${rec.video.video_id}" trong research.json`);
        }
      } else if (typeof rec.video.start_seconds === "number" && typeof rec.video.end_seconds === "number" && rec.video.end_seconds > rec.video.start_seconds) {
        playbackSeconds = rec.video.end_seconds - rec.video.start_seconds;
        hasPlaybackDuration = true;
      }

      if (hasPlaybackDuration) {
        const videoMinutes = playbackSeconds / 60;
        const estMinutes = videoMinutes + readingMinutes;
        if (estMinutes > targetMins * LENGTH_TOLERANCE) {
          add(id, "độ-dài", `ước tính ${Math.round(estMinutes)} phút (${Math.round(videoMinutes)} phút video + ${wordCount} từ, vượt target_minutes ${targetMins} × ${LENGTH_TOLERANCE})`);
        }
      }
    }
  }

  if (rec.quiz) {
    const qs = rec.quiz.questions ?? [];
    const idx = {};
    qs.forEach((q, i) => {
      idx[q.correct_index] = (idx[q.correct_index] ?? 0) + 1;
      const lens = (q.options ?? []).map((o) => o.text.length);
      const c = lens[q.correct_index], others = lens.filter((_, k) => k !== q.correct_index);
      if (c === undefined) { add(id, "quiz", `q${i + 1}: correct_index ngoài phạm vi`); return; }
      // Độ dài phương án không phải tiêu chí chấm (roles/05-lesson/quiz.md); chỉ cảnh báo để người viết tự xem lại.
      if (c > Math.max(...others) * 1.25) warn(id, "quiz-độ-dài", `q${i + 1}: đáp án đúng dài hơn hẳn nhiễu (${c} so với ${others.join("/")})`);
      if (c < Math.min(...others) * 0.5) warn(id, "quiz-độ-dài", `q${i + 1}: đáp án đúng ngắn hơn hẳn nhiễu (${c} so với ${others.join("/")})`);
      if (!q.explanation || q.explanation.length < 40) add(id, "quiz", `q${i + 1}: explanation quá ngắn`);
    });
    if (qs.length >= 5) for (const [k, n] of Object.entries(idx)) if (n / qs.length > 0.5) add(id, "quiz-vị-trí", `${n}/${qs.length} câu có đáp án đúng ở vị trí ${k}`);
  }

  if (rec.code?.mode === "fill") {
    const markers = [...(rec.code.starter_source ?? "").matchAll(/\{\{blank:([^}]+)\}\}/g)].map((m) => m[1]);
    const blanks = (rec.code.blanks ?? []).map((b) => b.id);
    if (blanks.length < 1 || blanks.length > 5) add(id, "fill", `số chỗ điền ${blanks.length} ngoài 1–5`);
    if (markers.slice().sort().join() !== blanks.slice().sort().join()) add(id, "fill", "marker trong starter không khớp blanks");
    if (
      (courseLocale === "vi" && /test\w* (?:bên dưới|dưới đây) kiểm tra/i.test(rec.code.instructions ?? "")) ||
      (courseLocale === "en" && /tests?\s+below\s+(?:check|verify|run)/i.test(rec.code.instructions ?? ""))
    ) {
      add(id, "fill", "instructions hứa app chạy test");
    }

    const allAccepted = [];
    for (const b of rec.code.blanks ?? []) {
      const bid = b?.id || "?";
      if (!Array.isArray(b?.accepted_answers) || b.accepted_answers.length === 0) {
        add(id, "fill-đáp-án", `blank "${bid}": thiếu accepted_answers`);
        continue;
      }
      const normSet = new Set();
      let hasEmptyOrDup = false;
      const normAnswers = [];
      for (const rawAns of b.accepted_answers) {
        const na = normExpr(rawAns);
        if (!na || normSet.has(na)) {
          hasEmptyOrDup = true;
        } else {
          normSet.add(na);
          normAnswers.push(na);
          allAccepted.push(na);
        }
      }
      if (hasEmptyOrDup) add(id, "fill-đáp-án", `blank "${bid}": có đáp án rỗng hoặc trùng lặp`);

      const fb = typeof b.feedback === "string" ? b.feedback : "";
      if (typeof b.feedback === "string") {
        if (fb.trim().length === 0) {
          add(id, "fill-chất-lượng", `blank "${bid}": feedback rỗng`);
        } else if (fb.trim().length < 20) {
          warn(id, "fill-chất-lượng", `blank "${bid}": feedback quá ngắn (< 20 ký tự)`);
        }
      }
      if (fb.includes("```")) {
        add(id, "fill-lộ-đáp-án", `blank "${bid}": feedback không được chứa code block`);
      }
      const normFb = normExpr(fb);
      if (normAnswers.some((na) => na.length >= 8 && normFb.includes(na))) {
        add(id, "fill-lộ-đáp-án", `blank "${bid}": feedback lộ nguyên văn đáp án`);
      }

      if (normAnswers.length > 0) {
        const productMatches = normAnswers.map((na) => na.match(TWO_PRODUCT_SUM_REGEX));
        if (productMatches.every((m) => m !== null && m[1] !== m[2] && m[3] !== m[4])) {
          const [, x1, y1, x2, y2] = productMatches[0];
          const hasSwapped = normAnswers.some((na) => na.includes(`${y1} * ${x1}`) || na.includes(`${y2} * ${x2}`));
          if (!hasSwapped) {
            add(id, "fill-thiếu-biến-thể", `blank "${bid}": biểu thức nhân số học thiếu biến thể giao hoán trong accepted_answers`);
          }
        }
      }
    }

    (rec.code.hints ?? []).forEach((h, hi) => {
      const hs = typeof h === "string" ? h : "";
      if (hs.includes("```")) add(id, "fill-lộ-đáp-án", `hint[${hi}]: không được chứa code block`);
      const normH = normExpr(hs);
      if (allAccepted.some((na) => na.length >= 8 && normH.includes(na))) {
        add(id, "fill-lộ-đáp-án", `hint[${hi}]: lộ nguyên văn đáp án`);
      }
    });

    const instr = typeof rec.code.instructions === "string" ? rec.code.instructions : "";
    if (typeof rec.code.instructions === "string") {
      if (instr.trim().length === 0) {
        add(id, "fill-chất-lượng", "instructions rỗng");
      } else if (instr.trim().length < 40) {
        warn(id, "fill-chất-lượng", "instructions quá ngắn (< 40 ký tự)");
      }
    }
    if (
      (courseLocale === "vi" && FILL_FORMULA_DICTATION_REGEX.test(instr)) ||
      (courseLocale === "en" && EN_FILL_FORMULA_DICTATION_REGEX.test(instr))
    ) {
      add(id, "fill-lộ-công-thức", `instructions đọc hộ công thức từng biến thay vì nêu yêu cầu để người học tự suy luận`);
    }
    const normInstr = normExpr(instr);
    if (allAccepted.some((na) => na.length >= 12 && normInstr.includes(na))) {
      add(id, "fill-lộ-đáp-án", `instructions chứa nguyên văn đáp án của chỗ trống`);
    }

    if (rec.code.starter_source && rec.code.reference_solution && rec.code.starter_source.trim() === rec.code.reference_solution.trim()) {
      add(id, "fill-chất-lượng", `starter_source trùng reference_solution`);
    }
  }

  if (rec.practice) (rec.practice.checklist_items ?? []).forEach((s, i) => {
    if ((s.title ?? "").length > 60) add(id, "practice", `p${i + 1}: title > 60 ký tự`);
    if (!s.action || !s.expected) add(id, "practice", `p${i + 1}: thiếu action hoặc expected`);
    if ((s.action ?? "").length > ACTION_MAX) add(id, "practice", `p${i + 1}: action ${s.action.length} ký tự > ${ACTION_MAX} (tách mã vào snippet, giữ action là lời dẫn)`);
    if ((s.action ?? "").includes("```")) add(id, "practice", `p${i + 1}: action chứa code fence (đưa mã vào snippet)`);
    if (s.snippet !== undefined && (typeof s.snippet?.language !== "string" || !s.snippet.language.trim() || typeof s.snippet?.code !== "string" || !s.snippet.code.trim())) add(id, "practice", `p${i + 1}: snippet phải có language và code là chuỗi không rỗng`);
    if (!Array.isArray(s.common_errors) || s.common_errors.filter((x) => typeof x === "string" && x.trim().length > 0).length === 0) add(id, "practice", `p${i + 1}: common_errors rỗng`);
  });

  if (frameStrings.length > 0) {
    const codeSnippets = [];
    if (rec.article?.description_markdown) {
      const cbs = [...rec.article.description_markdown.matchAll(/```[\w]*\n([\s\S]*?)```/g)].map((m) => m[1]);
      codeSnippets.push(...cbs);
    }
    if (rec.code?.starter_source) codeSnippets.push(rec.code.starter_source);
    if (rec.code?.solution_source) codeSnippets.push(rec.code.solution_source);
    if (rec.practice?.instructions_markdown) {
      const pbs = [...rec.practice.instructions_markdown.matchAll(/```[\w]*\n([\s\S]*?)```/g)].map((m) => m[1]);
      codeSnippets.push(...pbs);
    }
    const literals = [];
    for (const snip of codeSnippets) {
      const matches = [...snip.matchAll(/"([^"\n]+)"/g)].map((m) => m[1].trim());
      literals.push(...matches);
    }
    for (const [, raw] of visibleTexts(rec)) {
      const qm = [...raw.matchAll(/"([^"\n]+)"/g)].map((m) => m[1].trim());
      literals.push(...qm);
    }

    const checkedLiterals = new Set();
    for (const lit of literals) {
      if (lit.length < 6 || checkedLiterals.has(lit)) continue;
      checkedLiterals.add(lit);
      if (frameStrings.includes(lit)) continue;
      for (const fStr of frameStrings) {
        const dist = levenshtein(lit, fStr);
        if (dist >= 1 && dist <= 2) {
          add(id, "frame-chuỗi", `"${lit}" lệch so với frame.md "${fStr}" (khoảng cách ${dist})`);
        }
      }
    }
  }

  if (rec.verification_plan !== undefined) {
    if (!Array.isArray(rec.verification_plan)) {
      add(id, "verification_plan", "verification_plan phải là mảng");
    } else {
      rec.verification_plan.forEach((step, i) => {
        if (step && typeof step === "object" && Object.hasOwn(step, "tier") && step.tier !== undefined) {
          if (step.tier !== 1 && step.tier !== 2) {
            add(id, "verification_plan", `bước ${step.id || i + 1}: tier phải là 1 hoặc 2 (nhận ${JSON.stringify(step.tier)})`);
          }
        }
      });
    }
  }

  const outputBlockLocations = [];
  for (const { fieldKey, text } of extractVisibleMarkdownFields(rec)) {
    const fieldLines = text.split(/\r?\n/);
    const blocks = extractMarkdownCodeBlocks(text);
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (b.hasOutputMeta) {
        outputBlockLocations.push(`${fieldKey} dòng ${b.startLine}`);
      }
      if (i > 0) {
        const prev = blocks[i - 1];
        const adjacent = fieldLines.slice(prev.closeLineIdx + 1, b.openLineIdx).every((l) => l.trim() === "");
        if (adjacent) {
          if (UNMARKED_OUTPUT_LANGS.has(b.lang) && !b.hasOutputMeta) {
            add(
              id,
              "khối-output",
              `${fieldKey} dòng ${b.startLine}: khối \`${b.lang}\` đứng ngay sau fenced block khác nhưng thiếu meta \`output\` (gắn \`\`\`${b.lang} output hoặc đổi cách trình bày)`,
            );
          }
          if (b.hasOutputMeta && prev.isIllustrative) {
            add(
              id,
              "output-sau-illustrative",
              `${fieldKey} dòng ${b.startLine}: khối \`output\` không được đứng ngay sau khối \`illustrative\` (dòng ${prev.startLine})`,
            );
          }
        }
      }
    }
  }

  if (outputBlockLocations.length > 0) {
    const plan = Array.isArray(rec.verification_plan) ? rec.verification_plan : [];
    const tier2Steps = plan.filter(
      (step) => step && typeof step === "object" && (step.tier === undefined || step.tier === 2),
    );
    if (tier2Steps.length === 0) {
      add(
        id,
        "kiểm-chứng-tầng-2",
        `bài có khối kết quả chạy (${outputBlockLocations[0]}) nhưng verification_plan thiếu bước tier: 2`,
      );
    } else {
      tier2Steps.forEach((step, idx) => {
        const sid = typeof step.id === "string" && step.id.trim() ? step.id.trim() : `v${idx + 1}`;
        const reason = step.not_run_reason;
        if (reason !== null && reason !== undefined && typeof reason !== "string") {
          add(id, "kiểm-chứng-tầng-2", `bước ${sid}: not_run_reason phải là null hoặc chuỗi lý do hợp lệ`);
          return;
        }
        if (typeof reason === "string" && reason.trim() !== "" && !isValidTier2NotRunReason(reason)) {
          add(
            id,
            "kiểm-chứng-tầng-2",
            `bước ${sid}: not_run_reason "${reason.trim()}" không thuộc danh sách hợp lệ ở Tầng 2 (API key trả phí, ví/tiền thật, GUI, DB ngoài)`,
          );
        }
      });
    }
  }

  const needsRun = computeLessonNeedsRun(rec);
  if (needsRun && !fs.existsSync(path.join(dir, "verification", `${id}.md`))) add(id, "verification", "thiếu verification/<id>.md");
}

if (warnings.length) console.error(warnings.join("\n"));
if (problems.length) { console.log(problems.join("\n")); process.exit(1); }
console.log(`ok: ${ids.length} lesson`);
