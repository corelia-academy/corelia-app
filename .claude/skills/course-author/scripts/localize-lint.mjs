// Deterministic validator for localized course outputs under .course-runs/<slug>/locales/<locale>/
// Exported functions + CLI: node localize-lint.mjs <course-dir> [locale] [lesson_id ...]
import fs from "node:fs";
import path from "node:path";
import { extractMarkdownCodeBlocks } from "./code-blocks.mjs";
import { computeLabels, formatLessonLabel, normalizeContentLocale } from "./labels-lib.mjs";

export const SUPPORTED_LOCALES = ["en", "zh-CN", "ko", "es", "zh-TW", "vi", "ja"];

const ENGLISH_LEAK_WORDS = ["and", "are", "but", "from", "is", "just", "not", "only", "that", "the", "this", "with"];
const LEAK_WORD = new RegExp(`(?<![\\w.:]|\\w-)(?:${ENGLISH_LEAK_WORDS.join("|")})(?!\\w|-\\w|\\s*\\(|::|\\.\\w)`, "g");
const NAME_CONNECTOR = new RegExp(`(\\b[A-Z][\\w+#.-]*)\\s+(?:${ENGLISH_LEAK_WORDS.join("|")})\\s+(?=[A-Z])`, "g");

const INTERNAL_ID_REGEX = /\b(?:L\d+-\d+|M\d+|S\d{2})\b/;
const UNTRANSLATED_EN_LABEL_REGEX = /\b[Pp]art\s+[A-Z]+\s*(?:,\s*[Ll]esson\s+\d+|\([^)]*\b[Ll]esson\s+\d+[^)]*\))/;

// Vietnamese checks synced with lesson-lint.mjs
const VI_PRONOUN_REGEX = /(?<![\p{L}\p{N}])(?:Mình|mình (?:sẽ|thử|cùng|đã)|tôi|chúng tôi|các em)(?![\p{L}\p{N}])/u;
const VI_INTERNAL_LEAK_REGEX = /\bverbatim\b|tài\s+liệu(?:\s+[\p{L}\p{N}_-]+){0,4}\s+đã\s+đọc|đã\s+đọc\s+ở\s+bài|\([^)]*(?:không\s+nêu|không\s+đề\s+cập)[^)]*\)|chỉ\s+so\s+khớp[^.\n]{0,80}tập\s+đáp\s+án|không\s+biên\s+dịch[^.\n]{0,60}trong\s+trình\s+duyệt/iu;
const VI_BANNED_TERM_REGEX = /(?<![\p{L}\p{N}_])(?:mô\s+hình\s+ngôn\s+ngữ(?:\s+lớn)?|lời\s+gọi\s+(?:API|Responses\s+API|Messages\s+API|OpenAI|SDK)|yêu\s+cầu\s+sinh\s+văn\s+bản|duyệt\s+mù|gửi\s+lên\s+mô\s+hình|máy\s+chủ\s+mô\s+hình|mô\s+hình\s+(?:quên|trả\s+lời|sinh\s+chữ|dự\s+đoán|tự\s+nhớ))(?![\p{L}\p{N}_])/iu;

// Taiwan vs Mainland terminology & script separation
const ZHTW_BANNED_MAINLAND_TERMS = /(?:软件|内存|信息|默认|接口|代码|视频|变量|函数)/;
const ZHTW_SIMPLIFIED_CHARS = /[这个为与发体实应构数据说运进还]/;
const ZHCN_BANNED_TAIWAN_TERMS = /(?:記憶體|軟體|資訊|預設|程式碼|影片|函式|變數|介面)/;

const normNewlines = (s) => String(s ?? "").replace(/\r\n?/g, "\n");
const normExpr = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

export function stripCodeAndMarkers(text) {
  return normNewlines(text)
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/\]\([^)]*\)/g, "] ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\{\{blank:[^}]*\}\}/g, " ")
    .replace(NAME_CONNECTOR, "$1 ");
}

export function extractFencedCodeBlocks(markdownText) {
  return extractMarkdownCodeBlocks(normNewlines(markdownText)).map(
    (b) => `${b.infoString}\n${normNewlines(b.code)}`,
  );
}

export function extractInlineCodeSpans(text) {
  if (typeof text !== "string" || !text.includes("`")) return [];
  const withoutFences = normNewlines(text).replace(/```[\s\S]*?```/g, " ");
  return [...withoutFences.matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim()).filter(Boolean);
}

function countCodeSpans(spans) {
  const counts = new Map();
  for (const span of spans) {
    counts.set(span, (counts.get(span) ?? 0) + 1);
  }
  return counts;
}

function assertInlineCodeParity(add, id, fieldLabel, srcText, locText) {
  const srcCounts = countCodeSpans(extractInlineCodeSpans(srcText ?? ""));
  const locCounts = countCodeSpans(extractInlineCodeSpans(locText ?? ""));
  for (const [span, count] of srcCounts.entries()) {
    const got = locCounts.get(span) ?? 0;
    if (got !== count) {
      add(
        id,
        "inline-code-biến-đổi",
        `${fieldLabel}: inline code \`${span}\` xuất hiện ${got} lần (bản gốc ${count} lần)`,
      );
    }
  }
  for (const [span, count] of locCounts.entries()) {
    if (!srcCounts.has(span)) {
      add(
        id,
        "inline-code-biến-đổi",
        `${fieldLabel}: thêm inline code \`${span}\` (${count} lần) không có trong bản gốc`,
      );
    }
  }
}

export function findEnglishLeaks(text) {
  return stripCodeAndMarkers(text).match(LEAK_WORD) ?? [];
}

function extractDiagramRefs(markdownText) {
  if (typeof markdownText !== "string") return [];
  return [...markdownText.matchAll(/\(\s*diagram:([^)\s]+)\s*\)/g)].map((m) => m[1].trim());
}

function collectProseEntries(locLesson) {
  const entries = [];
  const push = (where, val, checkScript = false) => {
    if (typeof val === "string" && val.trim()) {
      entries.push({ where, val, checkScript });
    }
  };
  push("title", locLesson.title, false);
  push("short_description", locLesson.short_description, true);
  push("summary", locLesson.summary, true);
  for (const [i, r] of (locLesson.resources ?? []).entries()) {
    push(`resources[${i}].title`, r?.title, false);
  }
  if (locLesson.article) {
    push("article.description_markdown", locLesson.article.description_markdown, true);
    for (const [di, d] of (locLesson.article.diagrams ?? []).entries()) {
      push(`article.diagrams[${di}].alt`, d?.alt, true);
      for (const [ni, n] of (d?.nodes ?? []).entries()) {
        push(`article.diagrams[${di}].nodes[${ni}].label`, n?.label, false);
      }
      for (const [ei, e] of (d?.edges ?? []).entries()) {
        push(`article.diagrams[${di}].edges[${ei}].label`, e?.label, false);
      }
    }
  }
  if (locLesson.video) {
    push("video.description_markdown", locLesson.video.description_markdown, true);
  }
  if (locLesson.quiz) {
    for (const [qi, q] of (locLesson.quiz.questions ?? []).entries()) {
      push(`quiz.questions[${qi}].prompt`, q?.prompt, true);
      push(`quiz.questions[${qi}].explanation`, q?.explanation, true);
      for (const [oi, o] of (q?.options ?? []).entries()) {
        push(`quiz.questions[${qi}].options[${oi}].text`, o?.text, false);
      }
    }
  }
  if (locLesson.code) {
    push("code.instructions", locLesson.code.instructions, true);
    for (const [hi, h] of (locLesson.code.hints ?? []).entries()) {
      push(`code.hints[${hi}]`, h, true);
    }
    for (const [bi, b] of (locLesson.code.blanks ?? []).entries()) {
      push(`code.blanks[${bi}].feedback`, b?.feedback, true);
    }
    for (const [ti, t] of (locLesson.code.tests ?? []).entries()) {
      push(`code.tests[${ti}].description`, t?.description, false);
      push(`code.tests[${ti}].failure_message`, t?.failure_message, false);
      push(`code.tests[${ti}].hint`, t?.hint, false);
    }
  }
  if (locLesson.practice) {
    push("practice.instructions_markdown", locLesson.practice.instructions_markdown, true);
    for (const [pi, s] of (locLesson.practice.checklist_items ?? []).entries()) {
      push(`practice.checklist_items[${pi}].title`, s?.title, false);
      push(`practice.checklist_items[${pi}].action`, s?.action, true);
      push(`practice.checklist_items[${pi}].expected`, s?.expected, true);
      push(`practice.checklist_items[${pi}].record`, s?.record, false);
      for (const [ci, errText] of (s?.common_errors ?? []).entries()) {
        push(`practice.checklist_items[${pi}].common_errors[${ci}]`, errText, false);
      }
    }
  }
  return entries;
}

const SINGLE_REF_BY_LOCALE = {
  en: /\b[Pp]art\s+([A-Z]+)\s*,\s*[Ll]esson\s+(?<!\d)(\d+)(?!\d)/g,
  es: /\b[Pp]art\s+([A-Z]+)\s*,\s*[Ll]ecci[oó]n\s+(?<!\d)(\d+)(?!\d)/g,
  ja: /\b[Pp]art\s+([A-Z]+)\s*,\s*レッスン\s*(?<!\d)(\d+)(?!\d)/g,
  ko: /\b[Pp]art\s+([A-Z]+)\s*,\s*레슨\s*(?<!\d)(\d+)(?!\d)/g,
  "zh-CN": /\b[Pp]art\s+([A-Z]+)\s*,\s*课时\s*(?<!\d)(\d+)(?!\d)/g,
  "zh-TW": /\b[Pp]art\s+([A-Z]+)\s*,\s*單元\s*(?<!\d)(\d+)(?!\d)/g,
  vi: /\b[Pp]art\s+([A-Z]+)\s*,\s*[Bb]ài\s+(?<!\d)(\d+)(?!\d)/g,
};

const GROUP_NOUN_BY_LOCALE = {
  en: /\b[Ll]esson\s*(?<!\d)(\d+)(?!\d)/g,
  es: /\b[Ll]ecci[oó]n\s*(?<!\d)(\d+)(?!\d)/g,
  ja: /レッスン\s*(?<!\d)(\d+)(?!\d)/g,
  ko: /레슨\s*(?<!\d)(\d+)(?!\d)/g,
  "zh-CN": /课时\s*(?<!\d)(\d+)(?!\d)/g,
  "zh-TW": /單元\s*(?<!\d)(\d+)(?!\d)/g,
  vi: /\b[Bb]ài\s*(?<!\d)(\d+)(?!\d)/g,
};

function checkLocaleProseHygiene(add, id, locale, entries, validLabels) {
  for (const { where, val, checkScript } of entries) {
    const clean = stripCodeAndMarkers(val);
    const trimmed = clean.trim();
    if (!trimmed) continue;

    const internal = clean.match(INTERNAL_ID_REGEX);
    if (internal) {
      add(id, "mã-nội-bộ", `${where}: "${internal[0]}"`);
    }

    if (locale !== "en") {
      if (UNTRANSLATED_EN_LABEL_REGEX.test(clean)) {
        add(id, "nhãn-bài-chưa-dịch", `${where}: "${clean.match(UNTRANSLATED_EN_LABEL_REGEX)?.[0]}" chưa chuyển sang nhãn của ${locale}`);
      }
      const leaks = [...new Set(findEnglishLeaks(val))];
      if (leaks.length > 0) {
        add(id, "rò-tiếng-anh", `${where}: còn từ nối tiếng Anh "${leaks.join('", "')}"`);
      }
    }

    if (locale === "vi") {
      const pron = clean.match(VI_PRONOUN_REGEX);
      if (pron) add(id, "xưng-hô", `${where}: "${pron[0].trim()}"`);
      const badTerm = clean.match(VI_BANNED_TERM_REGEX);
      if (badTerm) add(id, "thuật-ngữ", `${where}: "${badTerm[0]}"`);
      const leak = clean.match(VI_INTERNAL_LEAK_REGEX);
      if (leak) add(id, "rò-nội-bộ", `${where}: "${leak[0]}"`);

      const groupRanges = [];
      const groupRe = /\b[Pp]art\s+[A-Z]+\s*\([^)]+\)/g;
      let gm;
      while ((gm = groupRe.exec(clean)) !== null) {
        groupRanges.push([gm.index, gm.index + gm[0].length]);
      }
      const bRe = /\b[Bb]ài\s+\d+\b/g;
      let bm;
      while ((bm = bRe.exec(clean)) !== null) {
        const prefix = clean.slice(0, bm.index);
        const isSingle = /\b[Pp]art\s+[A-Z]+\s*,\s*$/.test(prefix);
        const isGroup = groupRanges.some(([s, e]) => bm.index >= s && bm.index + bm[0].length <= e);
        if (!isSingle && !isGroup) {
          add(id, "nhãn-bài", `${where}: "${bm[0]}" phải viết "Part X, Bài N" hoặc "Part X (Bài N, ...)"`);
        }
      }
    } else if (locale === "zh-TW") {
      const mainland = clean.match(ZHTW_BANNED_MAINLAND_TERMS);
      if (mainland) add(id, "thuật-ngữ-đại-lục", `${where}: "${mainland[0]}" không chuẩn Đài Loan`);
      const simp = clean.match(ZHTW_SIMPLIFIED_CHARS);
      if (simp) add(id, "ký-tự-giản-thể", `${where}: lẫn chữ giản thể "${simp[0]}"`);
    } else if (locale === "zh-CN") {
      const tw = clean.match(ZHCN_BANNED_TAIWAN_TERMS);
      if (tw) add(id, "thuật-ngữ-đài-loan", `${where}: "${tw[0]}" không chuẩn zh-CN`);
    } else if (locale === "ja" && checkScript) {
      const nonAsciiCandidate = trimmed.replace(/Part\s+[A-Z]+\s*,?/g, "").trim();
      if (nonAsciiCandidate.length >= 30 && !/[\u3040-\u30ff]/.test(nonAsciiCandidate)) {
        add(id, "thiếu-tiếng-nhật", `${where}: văn bản dài >=30 ký tự không có Hiragana/Katakana`);
      }
    } else if (locale === "ko" && checkScript) {
      const nonAsciiCandidate = trimmed.replace(/Part\s+[A-Z]+\s*,?/g, "").trim();
      if (nonAsciiCandidate.length >= 30 && !/[\uac00-\ud7af]/.test(nonAsciiCandidate)) {
        add(id, "thiếu-tiếng-hàn", `${where}: văn bản dài >=30 ký tự không có Hangul`);
      }
    }

    if (validLabels) {
      const singleRe = SINGLE_REF_BY_LOCALE[locale];
      if (singleRe) {
        for (const m of clean.matchAll(singleRe)) {
          const canonicalLabel = formatLessonLabel(m[1], Number(m[2]), locale);
          if (!validLabels.has(canonicalLabel)) {
            add(id, "nhãn-bài", `${where}: "${m[0]}" không có trong bảng nhãn khóa`);
          }
        }
      }
      const groupNounRe = GROUP_NOUN_BY_LOCALE[locale];
      if (groupNounRe) {
        for (const gm of clean.matchAll(/\b[Pp]art\s+([A-Z]+)\s*[(\uff08]([^)\uff09]+)[)\uff09]/g)) {
          const letter = gm[1];
          for (const nm of gm[2].matchAll(groupNounRe)) {
            const canonicalLabel = formatLessonLabel(letter, Number(nm[1]), locale);
            if (!validLabels.has(canonicalLabel)) {
              add(id, "nhãn-bài", `${where}: "${nm[0]}" trong "${gm[0]}" không có trong bảng nhãn khóa`);
            }
          }
        }
      }
    }
  }
}

function assertCodeBlockParity(add, id, fieldLabel, srcText, locText) {
  const srcBlocks = extractFencedCodeBlocks(srcText ?? "");
  const locBlocks = extractFencedCodeBlocks(locText ?? "");
  if (srcBlocks.length !== locBlocks.length) {
    add(id, "code-block-lệch", `${fieldLabel}: số fenced code block (${locBlocks.length}) khác bản gốc (${srcBlocks.length})`);
    return;
  }
  for (let i = 0; i < srcBlocks.length; i++) {
    if (srcBlocks[i] !== locBlocks[i]) {
      add(id, "code-block-biến-đổi", `${fieldLabel}: fenced code block #${i + 1} bị thay đổi so với bản gốc`);
    }
  }
  assertInlineCodeParity(add, id, fieldLabel, srcText, locText);
}

export function lintLocalizedLesson(canonicalLesson, localizedLesson, locale, options = {}) {
  const problems = [];
  const normLoc = normalizeContentLocale(locale, locale);
  const lessonId = canonicalLesson?.lesson_id || localizedLesson?.lesson_id || "?";
  const prefixId = `${normLoc}/${lessonId}`;
  const add = (id, rule, detail) => problems.push(`${id}: ${rule}: ${detail}`);

  if (!localizedLesson || typeof localizedLesson !== "object") {
    add(prefixId, "cấu-trúc", "localized lesson phải là JSON object");
    return problems;
  }
  if (localizedLesson.lesson_id !== canonicalLesson.lesson_id) {
    add(prefixId, "khớp-id", `lesson_id "${localizedLesson.lesson_id}" khác "${canonicalLesson.lesson_id}"`);
  }
  if (normalizeContentLocale(localizedLesson.locale, "") !== normLoc) {
    add(prefixId, "khớp-locale", `locale "${localizedLesson.locale}" khác "${normLoc}"`);
  }
  for (const key of ["title", "short_description", "summary"]) {
    if (typeof localizedLesson[key] !== "string" || !localizedLesson[key].trim()) {
      add(prefixId, "thiếu-trường", `${key} rỗng`);
    }
  }

  // Resources parity (count + exact URL order)
  const srcRes = Array.isArray(canonicalLesson.resources) ? canonicalLesson.resources : [];
  const locRes = Array.isArray(localizedLesson.resources) ? localizedLesson.resources : [];
  if (srcRes.length !== locRes.length) {
    add(prefixId, "resources-lệch", `số lượng resources (${locRes.length}) khác bản gốc (${srcRes.length})`);
  } else {
    for (let i = 0; i < srcRes.length; i++) {
      if (locRes[i]?.url !== srcRes[i]?.url) {
        add(prefixId, "resources-url", `resources[${i}].url bị đổi (${locRes[i]?.url} !== ${srcRes[i]?.url})`);
      }
      if (!locRes[i]?.title?.trim()) {
        add(prefixId, "resources-title", `resources[${i}].title rỗng`);
      }
    }
  }

  // Determine canonical format
  const canonicalType = canonicalLesson.article
    ? "article"
    : canonicalLesson.video
      ? "video"
      : canonicalLesson.quiz
        ? "quiz"
        : canonicalLesson.code
          ? "code"
          : canonicalLesson.practice
            ? "practice"
            : null;

  for (const fmt of ["article", "video", "quiz", "code", "practice"]) {
    if (fmt === canonicalType && !localizedLesson[fmt]) {
      add(prefixId, "thiếu-khối", `thiếu khối ${fmt}`);
    } else if (fmt !== canonicalType && localizedLesson[fmt] != null) {
      add(prefixId, "thừa-khối", `khối ${fmt} phải là null vì bản gốc thuộc loại ${canonicalType}`);
    }
  }

  if (canonicalType === "article" && localizedLesson.article) {
    const srcMd = canonicalLesson.article.description_markdown ?? "";
    const locMd = localizedLesson.article.description_markdown ?? "";
    if (!locMd.trim()) add(prefixId, "thiếu-trường", "article.description_markdown rỗng");
    assertCodeBlockParity(add, prefixId, "article", srcMd, locMd);

    const srcRefs = extractDiagramRefs(srcMd).slice().sort();
    const locRefs = extractDiagramRefs(locMd).slice().sort();
    if (srcRefs.join(",") !== locRefs.join(",")) {
      add(prefixId, "sơ-đồ-ref", `tham chiếu diagram:<id> (${locRefs.join(",")}) khác bản gốc (${srcRefs.join(",")})`);
    }

    const srcDiags = canonicalLesson.article.diagrams ?? [];
    const locDiags = localizedLesson.article.diagrams ?? [];
    if (srcDiags.length !== locDiags.length) {
      add(prefixId, "sơ-đồ-số-lượng", `số sơ đồ (${locDiags.length}) khác bản gốc (${srcDiags.length})`);
    } else {
      for (const sd of srcDiags) {
        const ld = locDiags.find((d) => d?.id === sd.id);
        if (!ld) {
          add(prefixId, "sơ-đồ-id", `thiếu sơ đồ id="${sd.id}"`);
          continue;
        }
        if (!ld.alt?.trim()) add(prefixId, "sơ-đồ-alt", `sơ đồ "${sd.id}" thiếu alt`);

        const srcNodeIds = (sd.nodes ?? []).map((n) => n.id);
        const locNodeIds = (ld.nodes ?? []).map((n) => n.id);
        if (srcNodeIds.length !== locNodeIds.length || srcNodeIds.some((nid) => !locNodeIds.includes(nid))) {
          add(prefixId, "sơ-đồ-nodes", `sơ đồ "${sd.id}": node IDs không khớp bản gốc`);
        } else {
          for (const ln of ld.nodes ?? []) {
            if (!ln.label?.trim()) add(prefixId, "sơ-đồ-node-label", `sơ đồ "${sd.id}" node "${ln.id}" thiếu label`);
          }
        }

        const srcEdges = (sd.edges ?? []).map((e) => `${e.from}->${e.to}`).sort();
        const locEdges = (ld.edges ?? []).map((e) => `${e.from}->${e.to}`).sort();
        if (srcEdges.join(",") !== locEdges.join(",")) {
          add(prefixId, "sơ-đồ-edges", `sơ đồ "${sd.id}": edges (from->to) không khớp bản gốc`);
        }
      }
    }
  }

  if (canonicalType === "video" && localizedLesson.video) {
    const srcMd = canonicalLesson.video.description_markdown ?? "";
    const locMd = localizedLesson.video.description_markdown ?? "";
    if (!locMd.trim()) add(prefixId, "thiếu-trường", "video.description_markdown rỗng");
    assertCodeBlockParity(add, prefixId, "video", srcMd, locMd);
  }

  if (canonicalType === "quiz" && localizedLesson.quiz) {
    const srcQs = canonicalLesson.quiz.questions ?? [];
    const locQs = localizedLesson.quiz.questions ?? [];
    if (srcQs.length !== locQs.length) {
      add(prefixId, "quiz-số-câu", `số câu hỏi (${locQs.length}) khác bản gốc (${srcQs.length})`);
    } else {
      for (let i = 0; i < srcQs.length; i++) {
        const sq = srcQs[i];
        const lq = locQs[i];
        if (lq?.id !== sq.id) {
          add(prefixId, "quiz-id", `questions[${i}].id="${lq?.id}" khác "${sq.id}"`);
          continue;
        }
        if (!lq.prompt?.trim()) add(prefixId, "quiz-prompt", `${sq.id}: prompt rỗng`);
        if (!lq.explanation?.trim()) add(prefixId, "quiz-explanation", `${sq.id}: explanation rỗng`);

        const srcOpts = sq.options ?? [];
        const locOpts = lq.options ?? [];
        if (srcOpts.length !== locOpts.length) {
          add(prefixId, "quiz-options", `${sq.id}: số phương án (${locOpts.length}) khác bản gốc (${srcOpts.length})`);
        } else {
          for (let j = 0; j < srcOpts.length; j++) {
            if (locOpts[j]?.id !== srcOpts[j]?.id) {
              add(prefixId, "quiz-option-id", `${sq.id} option[${j}]: id="${locOpts[j]?.id}" khác "${srcOpts[j]?.id}"`);
            }
            if (!locOpts[j]?.text?.trim()) {
              add(prefixId, "quiz-option-text", `${sq.id} option[${j}]: text rỗng`);
            }
          }
        }
      }
    }
  }

  if (canonicalType === "code" && localizedLesson.code) {
    const sc = canonicalLesson.code;
    const lc = localizedLesson.code;
    if (!lc.instructions?.trim()) add(prefixId, "code-instructions", "instructions rỗng");
    assertCodeBlockParity(add, prefixId, "code.instructions", sc.instructions ?? "", lc.instructions ?? "");

    const srcHints = sc.hints ?? [];
    const locHints = lc.hints ?? [];
    if (srcHints.length !== locHints.length) {
      add(prefixId, "code-hints", `số hints (${locHints.length}) khác bản gốc (${srcHints.length})`);
    } else {
      for (let i = 0; i < srcHints.length; i++) {
        if (!locHints[i]?.trim()) add(prefixId, "code-hint", `hints[${i}] rỗng`);
        assertCodeBlockParity(add, prefixId, `code.hints[${i}]`, srcHints[i], locHints[i]);
      }
    }

    if (sc.mode === "fill") {
      const srcBlanks = sc.blanks ?? [];
      const locBlanks = lc.blanks ?? [];
      if (srcBlanks.length !== locBlanks.length) {
        add(prefixId, "code-blanks", `số blanks (${locBlanks.length}) khác bản gốc (${srcBlanks.length})`);
      } else {
        const allAccepted = [];
        for (const sb of srcBlanks) {
          for (const a of sb.accepted_answers ?? []) {
            const na = normExpr(a);
            if (na) allAccepted.push(na);
          }
          const lb = locBlanks.find((b) => b?.id === sb.id);
          if (!lb) {
            add(prefixId, "code-blank-id", `thiếu blank id="${sb.id}"`);
            continue;
          }
          if (!lb.feedback?.trim()) add(prefixId, "code-blank-feedback", `blank "${sb.id}" thiếu feedback`);
          if (lb.feedback?.includes("```")) add(prefixId, "fill-lộ-đáp-án", `blank "${sb.id}": feedback không được chứa code block`);
          const normFb = normExpr(lb.feedback);
          const ownAccepted = (sb.accepted_answers ?? []).map(normExpr).filter((x) => x.length >= 8);
          if (ownAccepted.some((na) => normFb.includes(na))) {
            add(prefixId, "fill-lộ-đáp-án", `blank "${sb.id}": feedback lộ nguyên văn đáp án`);
          }
        }
        locHints.forEach((h, hi) => {
          if (h?.includes("```")) add(prefixId, "fill-lộ-đáp-án", `hints[${hi}] không được chứa code block`);
          const nh = normExpr(h);
          if (allAccepted.some((na) => na.length >= 8 && nh.includes(na))) {
            add(prefixId, "fill-lộ-đáp-án", `hints[${hi}] lộ nguyên văn đáp án`);
          }
        });
        const normInstr = normExpr(lc.instructions);
        if (allAccepted.some((na) => na.length >= 12 && normInstr.includes(na))) {
          add(prefixId, "fill-lộ-đáp-án", "code.instructions lộ nguyên văn đáp án");
        }
      }
    } else if (sc.mode === "edit") {
      const srcTests = sc.tests ?? [];
      const locTests = lc.tests ?? [];
      if (srcTests.length !== locTests.length) {
        add(prefixId, "code-tests", `số tests (${locTests.length}) khác bản gốc (${srcTests.length})`);
      } else {
        for (const st of srcTests) {
          const lt = locTests.find((t) => t?.id === st.id);
          if (!lt) {
            add(prefixId, "code-test-id", `thiếu test id="${st.id}"`);
            continue;
          }
          if (!lt.description?.trim()) add(prefixId, "code-test-desc", `test "${st.id}" thiếu description`);
          if (st.failure_message?.trim() && !lt.failure_message?.trim()) {
            add(prefixId, "code-test-failmsg", `test "${st.id}" thiếu failure_message`);
          }
          if (st.hint?.trim() && !lt.hint?.trim()) {
            add(prefixId, "code-test-hint", `test "${st.id}" thiếu hint`);
          }
        }
      }
    }
  }

  if (canonicalType === "practice" && localizedLesson.practice) {
    const sp = canonicalLesson.practice;
    const lp = localizedLesson.practice;
    if (!lp.instructions_markdown?.trim()) add(prefixId, "practice-instructions", "instructions_markdown rỗng");
    assertCodeBlockParity(add, prefixId, "practice.instructions_markdown", sp.instructions_markdown ?? "", lp.instructions_markdown ?? "");

    const srcSteps = sp.checklist_items ?? [];
    const locSteps = lp.checklist_items ?? [];
    if (srcSteps.length !== locSteps.length) {
      add(prefixId, "practice-steps", `số bước (${locSteps.length}) khác bản gốc (${srcSteps.length})`);
    } else {
      for (const ss of srcSteps) {
        const ls = locSteps.find((s) => s?.id === ss.id);
        if (!ls) {
          add(prefixId, "practice-step-id", `thiếu bước id="${ss.id}"`);
          continue;
        }
        if (!ls.title?.trim() || !ls.action?.trim() || !ls.expected?.trim()) {
          add(prefixId, "practice-step", `bước "${ss.id}" thiếu title/action/expected`);
        }
        if (!Array.isArray(ls.common_errors) || ls.common_errors.filter((e) => typeof e === "string" && e.trim()).length === 0) {
          add(prefixId, "practice-errors", `bước "${ss.id}" common_errors rỗng`);
        }
      }
    }
  }

  const activeValidLabels = options?.validLabels ?? (normLoc === "vi" ? options?.validViLabels : null) ?? null;
  // Also preserve inline code spans in quiz & practice fields
  if (canonicalType === "quiz" && localizedLesson.quiz) {
    const sqs = canonicalLesson.quiz.questions ?? [];
    const lqs = localizedLesson.quiz.questions ?? [];
    sqs.forEach((sq, i) => {
      const lq = lqs[i];
      if (!lq) return;
      assertCodeBlockParity(add, prefixId, `quiz.questions[${i}].prompt`, sq.prompt ?? "", lq.prompt ?? "");
      assertCodeBlockParity(add, prefixId, `quiz.questions[${i}].explanation`, sq.explanation ?? "", lq.explanation ?? "");
      (sq.options ?? []).forEach((so, j) => {
        const lo = lq.options?.[j];
        if (lo) assertCodeBlockParity(add, prefixId, `quiz.questions[${i}].options[${j}].text`, so.text ?? "", lo.text ?? "");
      });
    });
  }
  if (canonicalType === "practice" && localizedLesson.practice) {
    const sSteps = canonicalLesson.practice.checklist_items ?? [];
    const lSteps = localizedLesson.practice.checklist_items ?? [];
    const locIds = lSteps.map((s) => s?.id).filter(Boolean);
    if (new Set(locIds).size !== lSteps.length) {
      add(prefixId, "practice-step-id", "trùng id trong practice.checklist_items");
    }
    for (const ss of sSteps) {
      const ls = lSteps.find((s) => s?.id === ss.id);
      if (!ls) continue;
      assertInlineCodeParity(add, prefixId, `practice.${ss.id}.action`, ss.action, ls.action);
      assertInlineCodeParity(add, prefixId, `practice.${ss.id}.expected`, ss.expected, ls.expected);
    }
  }
  const entries = collectProseEntries(localizedLesson);
  checkLocaleProseHygiene(add, prefixId, normLoc, entries, activeValidLabels);

  return problems;
}

export function lintLocalizedCourseMeta(canonicalCurriculum, canonicalFinalAssignment, localizedCourse, locale, options = {}) {
  const problems = [];
  const normLoc = normalizeContentLocale(locale, locale);
  const prefixId = `${normLoc}/course`;
  const add = (id, rule, detail) => problems.push(`${id}: ${rule}: ${detail}`);

  if (!localizedCourse || typeof localizedCourse !== "object") {
    add(prefixId, "cấu-trúc", "course.json phải là JSON object");
    return problems;
  }

  if (localizedCourse.locale !== undefined) {
    if (normalizeContentLocale(localizedCourse.locale, "") !== normLoc) {
      add(prefixId, "khớp-locale", `locale "${localizedCourse.locale}" khác "${normLoc}"`);
    }
  } else if (options?.requireDeclaredLocale) {
    add(prefixId, "khớp-locale", `thiếu trường locale khai báo "${normLoc}" trong course.json`);
  }

  const c = localizedCourse.course;
  if (!c || typeof c !== "object") {
    add(prefixId, "thiếu-course", "thiếu object course");
    return problems;
  }
  for (const field of ["title", "short_description", "description"]) {
    if (typeof c[field] !== "string" || !c[field].trim()) {
      add(prefixId, "thiếu-trường", `course.${field} rỗng`);
    }
  }

  const srcOutcomes = Array.isArray(canonicalCurriculum?.outcomes) ? canonicalCurriculum.outcomes : [];
  const locOutcomes = Array.isArray(c.learning_outcomes) ? c.learning_outcomes : [];
  if (srcOutcomes.length !== locOutcomes.length) {
    add(prefixId, "outcomes-lệch", `số learning_outcomes (${locOutcomes.length}) khác bản gốc (${srcOutcomes.length})`);
  } else {
    locOutcomes.forEach((o, i) => {
      if (typeof o !== "string" || !o.trim()) add(prefixId, "outcome-rỗng", `learning_outcomes[${i}] rỗng`);
    });
  }

  if (canonicalFinalAssignment) {
    for (const f of ["final_assignment_title", "final_assignment_description", "final_assignment_instructions"]) {
      if (typeof c[f] !== "string" || !c[f].trim()) {
        add(prefixId, "thiếu-bài-cuối-khóa", `course.${f} rỗng dù khóa có final_assignment.json`);
      }
    }
  }

  const srcMods = Array.isArray(canonicalCurriculum?.modules) ? canonicalCurriculum.modules : [];
  const locSecs = Array.isArray(localizedCourse.sections) ? localizedCourse.sections : [];
  if (srcMods.length !== locSecs.length) {
    add(prefixId, "sections-lệch", `số sections (${locSecs.length}) khác bản gốc (${srcMods.length})`);
  } else {
    for (let i = 0; i < srcMods.length; i++) {
      if (locSecs[i]?.module_id !== srcMods[i]?.module_id) {
        add(prefixId, "section-id", `sections[${i}].module_id="${locSecs[i]?.module_id}" khác "${srcMods[i]?.module_id}"`);
      }
      if (!locSecs[i]?.title?.trim() || !locSecs[i]?.description?.trim()) {
        add(prefixId, "section-nội-dung", `sections[${i}] (${srcMods[i]?.module_id}) thiếu title/description`);
      }
    }
  }

  const entries = [
    { where: "course.title", val: c.title, checkScript: false },
    { where: "course.short_description", val: c.short_description, checkScript: true },
    { where: "course.description", val: c.description, checkScript: true },
    ...(locOutcomes.map((o, i) => ({ where: `course.learning_outcomes[${i}]`, val: o, checkScript: false }))),
    ...(c.final_assignment_title ? [{ where: "course.final_assignment_title", val: c.final_assignment_title, checkScript: false }] : []),
    ...(c.final_assignment_description ? [{ where: "course.final_assignment_description", val: c.final_assignment_description, checkScript: true }] : []),
    ...(c.final_assignment_instructions ? [{ where: "course.final_assignment_instructions", val: c.final_assignment_instructions, checkScript: true }] : []),
    ...locSecs.flatMap((s, i) => [
      { where: `sections[${i}].title`, val: s.title, checkScript: false },
      { where: `sections[${i}].description`, val: s.description, checkScript: true },
    ]),
  ];
  const activeValidLabels = options?.validLabels ?? (normLoc === "vi" ? options?.validViLabels : null) ?? null;
  checkLocaleProseHygiene(add, prefixId, normLoc, entries, activeValidLabels);
  return problems;
}

export function lintLocalizedCourse(courseDir, options = {}) {
  const dir = path.resolve(courseDir);
  if (!fs.existsSync(dir)) {
    return [`localize: thiếu-thư-mục: không tìm thấy thư mục khóa ${dir}`];
  }
  const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
  const curriculumPath = path.join(dir, "curriculum.json");
  if (!fs.existsSync(curriculumPath)) {
    return [`localize: thiếu-file: không tìm thấy ${curriculumPath}`];
  }
  const curriculum = readJson(curriculumPath);
  const finalPath = path.join(dir, "final_assignment.json");
  const finalAssignment = fs.existsSync(finalPath) ? readJson(finalPath) : null;

  const localesDir = path.join(dir, "locales");
  if (!options.locale && !fs.existsSync(localesDir)) return [];

  const targetLocales = options.locale
    ? [normalizeContentLocale(options.locale, options.locale)]
    : fs.readdirSync(localesDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && SUPPORTED_LOCALES.includes(d.name))
        .map((d) => d.name);

  const problems = [];
  for (const loc of targetLocales) {
    const validLabels = new Set(Object.values(computeLabels(curriculum, { locale: loc }).lessons));
    const locRoot = path.join(localesDir, loc);
    if (!fs.existsSync(locRoot)) {
      problems.push(`${loc}: thiếu-thư-mục: không tìm thấy ${locRoot}`);
      continue;
    }
    const courseMetaPath = path.join(locRoot, "course.json");
    if (fs.existsSync(courseMetaPath)) {
      const locCourse = readJson(courseMetaPath);
      problems.push(...lintLocalizedCourseMeta(curriculum, finalAssignment, locCourse, loc, { validLabels, requireDeclaredLocale: true }));
    } else {
      problems.push(`${loc}/course: thiếu-file: thiếu ${courseMetaPath}`);
    }

    const lessonIds = Array.isArray(options.lessonIds) && options.lessonIds.length > 0
      ? options.lessonIds
      : (curriculum.modules ?? []).flatMap((m) => (m.lessons ?? []).map((l) => l.lesson_id)).filter(Boolean);

    for (const lid of lessonIds) {
      const canonPath = path.join(dir, "lessons", `${lid}.json`);
      const locPath = path.join(locRoot, "lessons", `${lid}.json`);
      if (!fs.existsSync(canonPath)) {
        problems.push(`${loc}/${lid}: thiếu-file-gốc: thiếu ${canonPath}`);
        continue;
      }
      if (!fs.existsSync(locPath)) {
        problems.push(`${loc}/${lid}: thiếu-file: thiếu ${locPath}`);
        continue;
      }
      const canon = readJson(canonPath);
      const locRec = readJson(locPath);
      problems.push(...lintLocalizedLesson(canon, locRec, loc, { validLabels }));
    }
  }
  return problems;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop())) {
  const dir = process.argv[2] ?? ".";
  const maybeLocale = process.argv[3];
  const locale = maybeLocale && SUPPORTED_LOCALES.includes(normalizeContentLocale(maybeLocale, maybeLocale))
    ? normalizeContentLocale(maybeLocale, maybeLocale)
    : undefined;
  const lessonIds = locale ? process.argv.slice(4) : process.argv.slice(3);
  const problems = lintLocalizedCourse(dir, { ...(locale ? { locale } : {}), ...(lessonIds.length ? { lessonIds } : {}) });
  if (problems.length > 0) {
    console.log(problems.join("\n"));
    process.exit(1);
  }
  console.log(`ok: localize-lint (${locale ?? "all locales"})`);
}
