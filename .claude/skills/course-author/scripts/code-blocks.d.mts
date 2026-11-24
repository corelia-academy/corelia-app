export const OUTPUT_LANGUAGES: Set<string>;
export const STATIC_LANG_ALIAS_MAP: Map<string, string>;

export interface MarkdownCodeBlock {
  index: number;
  startLine: number;
  openLineIdx: number;
  closeLineIdx: number;
  infoString: string;
  lang: string;
  meta: string;
  hasOutputMeta: boolean;
  isOutput: boolean;
  isIllustrative: boolean;
  normalizedStaticLang: string | null;
  code: string;
}

export interface VisibleMarkdownField {
  fieldKey: string;
  text: string;
}

export function classifyInfoString(
  rawInfo: string,
): Omit<MarkdownCodeBlock, "index" | "startLine" | "openLineIdx" | "closeLineIdx" | "code">;
export function extractMarkdownCodeBlocks(markdownText: string): MarkdownCodeBlock[];
export function extractVisibleMarkdownFields(lesson: Record<string, unknown>): VisibleMarkdownField[];
export function computeLessonNeedsRun(lesson: Record<string, unknown> | null | undefined): boolean;
