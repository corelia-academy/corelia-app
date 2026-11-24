// Phân loại ngôn ngữ và trích xuất khối code trong markdown dùng chung cho verify.ts, state.ts, lesson-lint.mjs và course-status-lib.mjs.

export const OUTPUT_LANGUAGES = new Set([
  "",
  "text",
  "plaintext",
  "console",
  "output",
  "log",
]);

export const STATIC_LANG_ALIAS_MAP = new Map([
  ["ts", "typescript"],
  ["typescript", "typescript"],
  ["tsx", "tsx"],
  ["js", "javascript"],
  ["javascript", "javascript"],
  ["py", "python"],
  ["python", "python"],
  ["rs", "rust"],
  ["rust", "rust"],
]);

export function classifyInfoString(rawInfo) {
  const infoString = typeof rawInfo === "string" ? rawInfo.trim() : "";
  const tokens = infoString ? infoString.split(/\s+/) : [];
  const lang = (tokens[0] ?? "").toLowerCase();
  const metaTokens = tokens.slice(1);
  const meta = metaTokens.join(" ");
  const hasOutputMeta = metaTokens.some((t) => t.toLowerCase() === "output");
  const isOutput = OUTPUT_LANGUAGES.has(lang) || hasOutputMeta;
  const isIllustrative = metaTokens.some((t) => t.toLowerCase() === "illustrative");
  const normalizedStaticLang = STATIC_LANG_ALIAS_MAP.get(lang) ?? null;
  return {
    infoString,
    lang,
    meta,
    hasOutputMeta,
    isOutput,
    isIllustrative,
    normalizedStaticLang,
  };
}

export function extractMarkdownCodeBlocks(markdownText) {
  if (typeof markdownText !== "string" || !markdownText.includes("```")) {
    return [];
  }
  const lines = markdownText.split(/\r?\n/);
  const blocks = [];
  let inFence = false;
  let fenceLen = 0;
  let startLine = 0;
  let openLineIdx = 0;
  let infoRaw = "";
  let buf = [];
  let blockIndex = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!inFence) {
      const openMatch = trimmed.match(/^(`{3,})(.*)$/);
      if (openMatch) {
        inFence = true;
        fenceLen = openMatch[1].length;
        infoRaw = openMatch[2] ?? "";
        openLineIdx = i;
        startLine = i + 1;
        buf = [];
      }
    } else {
      const closeMatch = trimmed.match(/^(`{3,})\s*$/);
      if (closeMatch && closeMatch[1].length >= fenceLen) {
        inFence = false;
        blockIndex += 1;
        const meta = classifyInfoString(infoRaw);
        blocks.push({
          index: blockIndex,
          startLine,
          openLineIdx,
          closeLineIdx: i,
          ...meta,
          code: buf.join("\n"),
        });
      } else {
        buf.push(line);
      }
    }
  }
  return blocks;
}

/**
 * Mọi trường chuỗi người học nhìn thấy theo schema thật (không quét verification_plan, starter_source, reference_solution).
 */
export function extractVisibleMarkdownFields(lesson) {
  const fields = [];
  if (!lesson || typeof lesson !== "object") return fields;
  const push = (fieldKey, value) => {
    if (typeof value === "string" && value.trim()) {
      fields.push({ fieldKey, text: value });
    }
  };

  push("short_description", lesson.short_description);
  push("summary", lesson.summary);
  push("article", lesson.article?.description_markdown);
  push("video", lesson.video?.description_markdown);
  push("practice_instructions", lesson.practice?.instructions_markdown);
  push("code_instructions", lesson.code?.instructions);

  if (Array.isArray(lesson.quiz?.questions)) {
    lesson.quiz.questions.forEach((q, idx) => {
      if (!q || typeof q !== "object") return;
      push(`quiz_q${idx + 1}_prompt`, q.prompt);
      push(`quiz_q${idx + 1}_explanation`, q.explanation);
      if (Array.isArray(q.options)) {
        q.options.forEach((opt, oIdx) => {
          if (opt && typeof opt === "object") {
            push(`quiz_q${idx + 1}_opt${oIdx + 1}`, opt.text);
          }
        });
      }
    });
  }

  if (Array.isArray(lesson.practice?.checklist_items)) {
    lesson.practice.checklist_items.forEach((step, idx) => {
      if (!step || typeof step !== "object") return;
      for (const k of ["title", "action", "expected", "record"]) {
        push(`practice_p${idx + 1}_${k}`, step[k]);
      }
      if (Array.isArray(step.common_errors)) {
        step.common_errors.forEach((errText, eIdx) => {
          push(`practice_p${idx + 1}_error${eIdx + 1}`, errText);
        });
      }
    });
  }

  return fields;
}

export function computeLessonNeedsRun(lesson) {
  if (!lesson || typeof lesson !== "object") return false;
  if (lesson.code !== undefined && lesson.code !== null) return true;
  if (lesson.practice !== undefined && lesson.practice !== null) return true;
  if (Array.isArray(lesson.verification_plan) && lesson.verification_plan.length > 0) {
    return true;
  }
  for (const { text } of extractVisibleMarkdownFields(lesson)) {
    const blocks = extractMarkdownCodeBlocks(text);
    if (blocks.some((b) => !b.isOutput)) {
      return true;
    }
  }
  return false;
}
