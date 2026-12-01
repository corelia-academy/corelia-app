// .claude/skills/course-author/scripts/labels-lib.mjs
// Module dùng chung tính toán nhãn Part/Bài, phát hiện tham chiếu đến bài kẹt và cập nhật nhãn hiển thị.

const LESSON_NOUN_BY_LOCALE = {
  vi: { prefix: "Bài ", suffix: "" },
  en: { prefix: "Lesson ", suffix: "" },
  ja: { prefix: "レッスン ", suffix: "" },
  ko: { prefix: "레슨 ", suffix: "" },
  "zh-CN": { prefix: "课时 ", suffix: "" },
  "zh-TW": { prefix: "單元 ", suffix: "" },
  es: { prefix: "Lección ", suffix: "" },
};

export function normalizeContentLocale(rawLocale, fallback = "vi") {
  if (typeof rawLocale !== "string") return fallback;
  const tag = rawLocale.trim().toLowerCase().replaceAll("_", "-");
  if (!tag) return fallback;
  if (["zh-tw", "zh-hk", "zh-mo", "zh-hant"].includes(tag) || tag.startsWith("zh-hant-")) return "zh-TW";
  const lang = tag.split("-")[0];
  if (lang === "zh") return "zh-CN";
  if (lang === "vn") return "vi";
  return ["en", "zh-CN", "ko", "es", "zh-TW", "vi", "ja"].includes(lang) ? lang : fallback;
}

export function formatLessonLabel(partLetter, lessonNum, locale = "vi") {
  const norm = normalizeContentLocale(locale, "vi");
  const spec = LESSON_NOUN_BY_LOCALE[norm] ?? LESSON_NOUN_BY_LOCALE.vi;
  return `Part ${partLetter}, ${spec.prefix}${lessonNum}${spec.suffix}`;
}

export function formatPartLetter(index) {
  let n = index;
  let label = "";
  do {
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return label;
}

export function computeLabels(curriculum, options = {}) {
  const filterLessonId = options.filterLessonId || (() => true);
  const omitEmptyModules = Boolean(options.omitEmptyModules);
  const locale = normalizeContentLocale(options.locale, "vi");
  const modules = curriculum?.modules ?? [];
  const labels = {
    lessons: {},
    modules: {},
  };

  let activePartIdx = 0;
  for (let modIdx = 0; modIdx < modules.length; modIdx++) {
    const mod = modules[modIdx];
    const rawLessons = mod.lessons ?? [];
    const visibleLessons = rawLessons.filter((l) => l.lesson_id && filterLessonId(l.lesson_id));

    if (omitEmptyModules && visibleLessons.length === 0) {
      continue;
    }

    const partLetter = formatPartLetter(activePartIdx);
    const partLabel = `Part ${partLetter}`;
    if (mod.module_id) {
      labels.modules[mod.module_id] = partLabel;
    }

    visibleLessons.forEach((les, lesIdx) => {
      const lessonNum = lesIdx + 1;
      const lessonLabel = formatLessonLabel(partLetter, lessonNum, locale);
      labels.lessons[les.lesson_id] = lessonLabel;
    });

    activePartIdx++;
  }

  return labels;
}

export function extractVisibleText(lessonRec) {
  if (!lessonRec || typeof lessonRec !== "object") return "";
  const parts = [];

  const walk = (val) => {
    if (typeof val === "string") {
      parts.push(val);
    } else if (Array.isArray(val)) {
      val.forEach(walk);
    } else if (val && typeof val === "object") {
      Object.values(val).forEach(walk);
    }
  };

  walk(lessonRec);
  return parts.join("\n");
}

function buildSingleLessonRefRegex(partLetter, lessonNum, locale = "vi") {
  const norm = normalizeContentLocale(locale, "vi");
  const numToken = `(?<!\\d)${lessonNum}(?!\\d)`;
  switch (norm) {
    case "en":
      return new RegExp(`\\b[Pp]art\\s+${partLetter}\\s*,\\s*[Ll]esson\\s+${numToken}`);
    case "es":
      return new RegExp(`\\b[Pp]art\\s+${partLetter}\\s*,\\s*[Ll]ecci[oó]n\\s+${numToken}`);
    case "ja":
      return new RegExp(`\\b[Pp]art\\s+${partLetter}\\s*,\\s*レッスン\\s*${numToken}`);
    case "ko":
      return new RegExp(`\\b[Pp]art\\s+${partLetter}\\s*,\\s*레슨\\s*${numToken}`);
    case "zh-CN":
      return new RegExp(`\\b[Pp]art\\s+${partLetter}\\s*,\\s*课时\\s*${numToken}`);
    case "zh-TW":
      return new RegExp(`\\b[Pp]art\\s+${partLetter}\\s*,\\s*單元\\s*${numToken}`);
    default:
      return new RegExp(`\\b[Pp]art\\s+${partLetter}\\s*,\\s*[Bb]ài\\s+${numToken}`);
  }
}

function buildGroupLessonRefRegex(partLetter, lessonNum, locale = "vi") {
  const norm = normalizeContentLocale(locale, "vi");
  const open = "[(\uff08]";
  const close = "[)\uff09]";
  const inner = "[^)\uff09]*";
  const numToken = `(?<!\\d)${lessonNum}(?!\\d)`;
  switch (norm) {
    case "en":
      return new RegExp(`\\b[Pp]art\\s+${partLetter}\\s*${open}${inner}(?:[Ll]esson\\s+)?${numToken}${inner}${close}`);
    case "es":
      return new RegExp(`\\b[Pp]art\\s+${partLetter}\\s*${open}${inner}(?:[Ll]ecci[oó]n\\s+)?${numToken}${inner}${close}`);
    case "ja":
      return new RegExp(`\\b[Pp]art\\s+${partLetter}\\s*${open}${inner}(?:レッスン\\s*)?${numToken}${inner}${close}`);
    case "ko":
      return new RegExp(`\\b[Pp]art\\s+${partLetter}\\s*${open}${inner}(?:레슨\\s*)?${numToken}${inner}${close}`);
    case "zh-CN":
      return new RegExp(`\\b[Pp]art\\s+${partLetter}\\s*${open}${inner}(?:课时\\s*)?${numToken}${inner}${close}`);
    case "zh-TW":
      return new RegExp(`\\b[Pp]art\\s+${partLetter}\\s*${open}${inner}(?:單元\\s*)?${numToken}${inner}${close}`);
    default:
      return new RegExp(`\\b[Pp]art\\s+${partLetter}\\s*${open}${inner}(?:[Bb]ài\\s+)?${numToken}${inner}${close}`);
  }
}

export function referencesLesson(text, partLetter, lessonNum, locale = "vi") {
  if (!text || typeof text !== "string" || !/^[A-Z]+$/.test(partLetter)) return false;
  if (buildSingleLessonRefRegex(partLetter, lessonNum, locale).test(text)) return true;
  if (buildGroupLessonRefRegex(partLetter, lessonNum, locale).test(text)) return true;
  return false;
}

function parseOrigLessonNumber(fullLabel) {
  if (!fullLabel || typeof fullLabel !== "string") return null;
  const m = fullLabel.match(/^Part\s+([A-Z]+),\s*(?:[Bb]ài|[Ll]esson|[Ll]ecci[oó]n|レッスン|레슨|课时|單元)\s*(\d+)/);
  if (!m) return null;
  return { partLetter: m[1], lessonNum: parseInt(m[2], 10) };
}

export function resolveCascadingStuckLessons(curriculum, initialStuckSet, rawLessonsMap, options = {}) {
  const locale = normalizeContentLocale(options.locale, "vi");
  const originalLabels = computeLabels(curriculum, { locale });
  const stuckSet = new Set(initialStuckSet);

  // Tạo metadata cho từng bài từ nhãn gốc
  const lessonInfoMap = new Map();
  for (const mod of curriculum.modules ?? []) {
    const rawLessons = mod.lessons ?? [];
    rawLessons.forEach((l) => {
      const fullLabel = originalLabels.lessons[l.lesson_id];
      const parsed = parseOrigLessonNumber(fullLabel);
      if (parsed) {
        lessonInfoMap.set(l.lesson_id, {
          partLetter: parsed.partLetter,
          lessonNum: parsed.lessonNum,
          fullLabel,
        });
      }
    });
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, rec] of rawLessonsMap.entries()) {
      if (stuckSet.has(id)) continue;

      const text = extractVisibleText(rec);
      let refsStuck = false;

      for (const stuckId of stuckSet) {
        const info = lessonInfoMap.get(stuckId);
        if (!info) continue;

        if (referencesLesson(text, info.partLetter, info.lessonNum, locale)) {
          refsStuck = true;
          break;
        }
      }

      if (refsStuck) {
        stuckSet.add(id);
        changed = true;
      }
    }
  }

  return { stuckSet, originalLabels, lessonInfoMap };
}

export function buildRelabeler(curriculum, stuckSet, options = {}) {
  const locale = normalizeContentLocale(options.locale, "vi");
  const originalLabels = computeLabels(curriculum, { locale });
  const newLabels = computeLabels(curriculum, {
    locale,
    filterLessonId: (id) => !stuckSet.has(id),
    omitEmptyModules: true,
  });

  const moduleByOrigLetter = new Map();
  const modules = curriculum.modules ?? [];

  for (const mod of modules) {
    const rawLessons = mod.lessons ?? [];
    const origModuleLabel = originalLabels.modules[mod.module_id];
    const newModuleLabel = newLabels.modules[mod.module_id];

    const origLetterMatch = origModuleLabel?.match(/^Part\s+([A-Z]+)$/);
    const origLetter = origLetterMatch ? origLetterMatch[1] : null;

    const newLetterMatch = newModuleLabel?.match(/^Part\s+([A-Z]+)$/);
    const newLetter = newLetterMatch ? newLetterMatch[1] : null;

    const lessonNumMap = new Map();
    rawLessons.forEach((l, origIdx) => {
      const origNum = origIdx + 1;
      const newLabel = newLabels.lessons[l.lesson_id];
      const parsed = parseOrigLessonNumber(newLabel);
      if (parsed) {
        lessonNumMap.set(origNum, parsed.lessonNum);
      }
    });

    if (origLetter) {
      moduleByOrigLetter.set(origLetter, {
        moduleId: mod.module_id,
        origLetter,
        newLetter, // có thể null nếu module bị loại bỏ hoàn toàn
        origModuleLabel,
        newModuleLabel,
        lessonNumMap,
      });
    }
  }

  // Hàm thay thế văn bản 1-pass bảo vệ collision và giữ nguyên nội dung code fence / inline code
  return function relabelText(text) {
    if (!text || typeof text !== "string") return text;

    const masked = [];
    const stash = (raw) => {
      const token = `__CORELIA_CODE_MASK_${masked.length}__`;
      masked.push(raw);
      return token;
    };

    // Mask fenced code blocks (3+ backticks or tildes) and inline code spans before relabeling prose
    let result = text.replace(
      /(^|\n)([ \t]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n[ \t]{0,3}\3[ \t]*(?=\n|$))/g,
      (_m, lead, block) => `${lead}${stash(block)}`,
    );
    result = result.replace(/(?<!`)(`+)([^\n]+?)\1(?!`)/g, (m) => stash(m));

    // 1. Dạng gộp: Part X (Bài 1, Bài 3) hoặc theo locale
    result = result.replace(/\b[Pp]art\s+([A-Z]+)\s*([(\uff08])([^)\uff09]+)([)\uff09])/g, (match, letter, openP, innerList, closeP) => {
      const m = moduleByOrigLetter.get(letter);
      if (!m) return match;

      const targetLetter = m.newLetter || m.origLetter;
      const updatedInner = innerList.replace(
        /(\b[Bb]ài\s*|\b[Ll]esson\s*|\b[Ll]ecci[oó]n\s*|レッスン\s*|레슨\s*|课时\s*|單元\s*)?(?<!\d)(\d+)(?!\d)/g,
        (subMatch, prefix, numStr) => {
          const oldNum = parseInt(numStr, 10);
          const newNum = m.lessonNumMap.get(oldNum);
          if (newNum !== undefined) {
            return (prefix || "") + newNum;
          }
          return subMatch;
        },
      );

      return `__CORELIA_PART_GROUP__${targetLetter}__START__${openP}${updatedInner}${closeP}__CORELIA_PART_GROUP__END__`;
    });

    // 2. Dạng đơn theo locale
    const singleRegexByLocale = (() => {
      switch (locale) {
        case "en":
          return /\b[Pp]art\s+([A-Z]+)\s*,\s*[Ll]esson\s+(?<!\d)(\d+)(?!\d)/g;
        case "es":
          return /\b[Pp]art\s+([A-Z]+)\s*,\s*[Ll]ecci[oó]n\s+(?<!\d)(\d+)(?!\d)/g;
        case "ja":
          return /\b[Pp]art\s+([A-Z]+)\s*,\s*レッスン\s*(?<!\d)(\d+)(?!\d)/g;
        case "ko":
          return /\b[Pp]art\s+([A-Z]+)\s*,\s*레슨\s*(?<!\d)(\d+)(?!\d)/g;
        case "zh-CN":
          return /\b[Pp]art\s+([A-Z]+)\s*,\s*课时\s*(?<!\d)(\d+)(?!\d)/g;
        case "zh-TW":
          return /\b[Pp]art\s+([A-Z]+)\s*,\s*單元\s*(?<!\d)(\d+)(?!\d)/g;
        default:
          return /\b[Pp]art\s+([A-Z]+)\s*,\s*[Bb]ài\s+(?<!\d)(\d+)(?!\d)/g;
      }
    })();

    result = result.replace(singleRegexByLocale, (match, letter, numStr) => {
      const m = moduleByOrigLetter.get(letter);
      if (!m) return match;

      const targetLetter = m.newLetter || m.origLetter;
      const oldNum = parseInt(numStr, 10);
      const newNum = m.lessonNumMap.get(oldNum);
      const finalNum = newNum !== undefined ? newNum : oldNum;

      return `__CORELIA_PART_SINGLE__${targetLetter}__NUM__${finalNum}__END__`;
    });

    // 3. Dạng Part độc lập: Part X đổi thành Part Y khi module trước bị kẹt toàn bộ
    result = result.replace(/\bPart\s+([A-Z]+)\b/g, (match, letter) => {
      const m = moduleByOrigLetter.get(letter);
      if (!m || !m.newLetter || m.newLetter === m.origLetter) return match;
      return `__CORELIA_PART_STANDALONE__${m.newLetter}__END__`;
    });

    // 4. Khôi phục placeholder về chuỗi hoàn chỉnh theo locale rồi mở lại code đã khóa
    result = result.replace(/__CORELIA_PART_GROUP__([A-Z]+)__START__([(\uff08][^)\uff09]+[)\uff09])__CORELIA_PART_GROUP__END__/g, "Part $1 $2");
    result = result.replace(/__CORELIA_PART_SINGLE__([A-Z]+)__NUM__(\d+)__END__/g, (_, pLetter, num) => formatLessonLabel(pLetter, num, locale));
    result = result.replace(/__CORELIA_PART_STANDALONE__([A-Z]+)__END__/g, "Part $1");

    for (let i = masked.length - 1; i >= 0; i--) {
      result = result.replace(`__CORELIA_CODE_MASK_${i}__`, () => masked[i]);
    }

    return result;
  };
}

const PROTECTED_RELABEL_KEYS = new Set([
  "starter_source",
  "reference_solution",
  "solution",
  "accepted_answers",
  "file",
  "file_path",
  "snippet",
  "url",
  "youtube_url",
  "id",
  "lesson_id",
  "section_id",
  "course_id",
  "module_id",
]);

export function relabelObject(obj, relabelTextFn) {
  if (!obj) return obj;
  if (typeof obj === "string") {
    return relabelTextFn(obj);
  }
  if (Array.isArray(obj)) {
    return obj.map((item) => relabelObject(item, relabelTextFn));
  }
  if (typeof obj === "object") {
    const res = {};
    for (const [k, v] of Object.entries(obj)) {
      res[k] = PROTECTED_RELABEL_KEYS.has(k) ? v : relabelObject(v, relabelTextFn);
    }
    return res;
  }
  return obj;
}
