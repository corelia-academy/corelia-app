type CaptionTrack = "manual" | "auto";

export interface CaptionCue {
  start_ms: number;
  end_ms: number;
  text: string;
}

export interface CaptionWindow {
  start_seconds: number;
  end_seconds: number;
  cue_count: number;
  cue_text_sha256: string;
  excerpt: string;
}

export interface CaptionOutlineSegment {
  start_seconds: number;
  end_seconds: number;
  text: string;
}

export interface CaptionOutlineResult {
  ok: boolean;
  video_id: string;
  duration_seconds?: number;
  duration_source?: "metadata" | "last_cue";
  language?: string;
  track?: CaptionTrack;
  segments?: CaptionOutlineSegment[];
  truncated?: boolean;
  range?: {
    start_seconds: number;
    end_seconds: number;
  };
  reason?:
    | "yt_dlp_not_found"
    | "caption_download_failed"
    | "english_captions_unavailable"
    | "captions_do_not_match_query"
    | "range_has_no_captions"
    | "temporary_cleanup_failed";
}

export interface CaptionLookupResult {
  ok: boolean;
  video_id: string;
  language?: string;
  track?: CaptionTrack;
  matches?: CaptionWindow[];
  reason?:
    | "yt_dlp_not_found"
    | "caption_download_failed"
    | "english_captions_unavailable"
    | "captions_do_not_match_query"
    | "range_has_no_captions"
    | "temporary_cleanup_failed";
}

export interface VideoFrameSample {
  seconds: number;
  path: string;
  bytes: number;
  sha256: string;
}

export interface VideoFramesResult {
  ok: boolean;
  video_id: string;
  duration_seconds?: number;
  range?: {
    start_seconds: number;
    end_seconds: number;
  };
  out_dir?: string;
  frames?: VideoFrameSample[];
  reason?:
    | "yt_dlp_not_found"
    | "ffmpeg_not_found"
    | "duration_unavailable"
    | "frame_extraction_failed";
}

const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "youtu.be",
]);
const MAX_MATCHES = 3;
const MAX_WINDOW_SECONDS = 45;
const MAX_EXCERPT_CHARS = 280;
export const MAX_OUTLINE_DURATION_SECONDS = 720;
export const MAX_OUTLINE_SEGMENTS = 30;
export const MAX_OUTLINE_CHARS = 10_000;

const STOP_WORDS = new Set([
  "about",
  "after",
  "again",
  "also",
  "and",
  "are",
  "because",
  "been",
  "before",
  "being",
  "between",
  "but",
  "can",
  "could",
  "does",
  "during",
  "each",
  "for",
  "from",
  "had",
  "has",
  "have",
  "into",
  "its",
  "lesson",
  "more",
  "most",
  "not",
  "only",
  "other",
  "our",
  "out",
  "over",
  "same",
  "some",
  "such",
  "than",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "under",
  "use",
  "used",
  "using",
  "very",
  "was",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "who",
  "why",
  "will",
  "with",
  "would",
  "you",
  "your",
]);

function parseTime(value: string): number | null {
  const match = /^(?:(\d{2,}):)?(\d{2}):(\d{2})(?:[.,](\d{1,3}))?$/.exec(
    value.trim(),
  );
  if (!match) return null;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const milliseconds = Number((match[4] ?? "").padEnd(3, "0"));
  if (minutes > 59 || seconds > 59) return null;
  return ((hours * 3600 + minutes * 60 + seconds) * 1000) + milliseconds;
}

function cleanCueText(lines: string[]): string {
  return lines.join(" ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/** Parse VTT cues without retaining style, speaker, or formatting markup. */
export function parseWebVtt(input: string): CaptionCue[] {
  const cues: CaptionCue[] = [];
  for (const block of input.replace(/^\uFEFF/, "").split(/\r?\n\s*\r?\n/)) {
    const lines = block.split(/\r?\n/).map((line) => line.trim()).filter(
      Boolean,
    );
    const timeIndex = lines.findIndex((line) => line.includes("-->"));
    if (timeIndex < 0) continue;
    const [startText, endAndSettings = ""] = lines[timeIndex].split("-->", 2);
    const endText = endAndSettings.trim().split(/\s+/, 1)[0];
    const startMs = parseTime(startText);
    const endMs = parseTime(endText);
    const text = cleanCueText(lines.slice(timeIndex + 1));
    if (
      startMs === null || endMs === null || endMs <= startMs ||
      endMs - startMs > MAX_WINDOW_SECONDS * 1000 || !text
    ) continue;
    cues.push({ start_ms: startMs, end_ms: endMs, text });
  }
  return cues;
}

function tokens(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])
    .filter((token) => !STOP_WORDS.has(token)));
}

function excerpt(text: string): string {
  const chars = Array.from(text);
  return chars.length <= MAX_EXCERPT_CHARS
    ? text
    : `${chars.slice(0, MAX_EXCERPT_CHARS).join("").trimEnd()}…`;
}

async function sha256Bytes(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", copy);
  return Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function sha256(text: string): Promise<string> {
  return await sha256Bytes(new TextEncoder().encode(text));
}

function windowFor(cues: CaptionCue[], seedIndex: number): CaptionCue[] {
  let from = Math.max(0, seedIndex - 2);
  let to = Math.min(cues.length - 1, seedIndex + 4);
  while (
    from < seedIndex &&
    cues[to].end_ms - cues[from].start_ms > MAX_WINDOW_SECONDS * 1000
  ) from++;
  while (
    to > seedIndex &&
    cues[to].end_ms - cues[from].start_ms > MAX_WINDOW_SECONDS * 1000
  ) to--;
  return cues.slice(from, to + 1);
}

/** Return up to three short, time-coded windows with lexical overlap against a lesson query. */
export async function findCaptionWindows(
  cues: CaptionCue[],
  query: string,
): Promise<CaptionWindow[]> {
  const queryTokens = tokens(query);
  if (cues.length === 0 || queryTokens.size === 0) return [];

  const candidates = new Map<string, { cues: CaptionCue[]; score: number }>();
  cues.forEach((cue, index) => {
    const selected = windowFor(cues, index);
    const selectedTokens = tokens(selected.map((item) => item.text).join(" "));
    const score = [...queryTokens].filter((token) =>
      selectedTokens.has(token)
    ).length;
    if (score === 0) return;
    const start = Math.floor(selected[0].start_ms / 1000);
    const end = Math.ceil(selected[selected.length - 1].end_ms / 1000);
    const key = `${start}:${end}`;
    const existing = candidates.get(key);
    if (!existing || score > existing.score) {
      candidates.set(key, {
        cues: selected,
        score,
      });
    }
  });

  const ranked = [...candidates.values()].sort((a, b) =>
    b.score - a.score || a.cues[0].start_ms - b.cues[0].start_ms
  );
  const selected: typeof ranked = [];
  for (const candidate of ranked) {
    const first = candidate.cues[0].start_ms;
    const last = candidate.cues[candidate.cues.length - 1].end_ms;
    const overlaps = selected.some((other) => {
      const otherFirst = other.cues[0].start_ms;
      const otherLast = other.cues[other.cues.length - 1].end_ms;
      return Math.min(last, otherLast) - Math.max(first, otherFirst) > 0;
    });
    if (overlaps) continue;
    selected.push(candidate);
    if (selected.length === MAX_MATCHES) break;
  }

  return Promise.all(selected.map(({ cues: window }) => describeWindow(window)));
}

/** The evidence record for a run of cues: one hashing path for matched windows and explicit ranges. */
async function describeWindow(window: CaptionCue[]): Promise<CaptionWindow> {
  const normalizedCues = window.map((cue) =>
    `${cue.start_ms}-${cue.end_ms}:${cue.text}`
  ).join("\n");
  return {
    start_seconds: Math.floor(window[0].start_ms / 1000),
    end_seconds: Math.ceil(window[window.length - 1].end_ms / 1000),
    cue_count: window.length,
    cue_text_sha256: await sha256(normalizedCues),
    excerpt: excerpt(window.map((cue) => cue.text).join(" ")),
  };
}

/**
 * Evidence for a playback range chosen by reading the transcript (a teaching segment longer than one matched window):
 * the cues that lie fully inside [startSeconds, endSeconds]. Returns null when the range holds no cue. Anyone can
 * re-run it with the same range and get the same start, end, cue_count and cue_text_sha256.
 */
export async function captionWindowForRange(
  cues: CaptionCue[],
  startSeconds: number,
  endSeconds: number,
): Promise<CaptionWindow | null> {
  const inside = cues.filter((cue) =>
    cue.start_ms >= startSeconds * 1000 && cue.end_ms <= endSeconds * 1000
  );
  return inside.length === 0 ? null : await describeWindow(inside);
}

/**
 * Groups raw caption cues into coherent teaching segments covering the requested range (or the whole video).
 * Applies size bounds (MAX_OUTLINE_DURATION_SECONDS, MAX_OUTLINE_SEGMENTS, MAX_OUTLINE_CHARS) and returns
 * `truncated: true` with the covered range when the content exceeds the ceiling.
 */
export function buildCaptionOutline(
  cues: CaptionCue[],
  range?: { start: number; end: number },
): {
  segments: CaptionOutlineSegment[];
  truncated: boolean;
  range: { start_seconds: number; end_seconds: number };
} | null {
  const filteredCues = range
    ? cues.filter((cue) =>
      cue.start_ms >= range.start * 1000 && cue.end_ms <= range.end * 1000
    )
    : cues;

  if (filteredCues.length === 0) return null;

  const segments: CaptionOutlineSegment[] = [];
  let currentSegmentCues: CaptionCue[] = [];
  let truncated = false;
  let totalChars = 0;

  for (let i = 0; i < filteredCues.length; i++) {
    const cue = filteredCues[i];
    currentSegmentCues.push(cue);

    const segStartMs = currentSegmentCues[0].start_ms;
    const segEndMs = cue.end_ms;
    const segDurationMs = segEndMs - segStartMs;
    const isSentenceEnd = /[.!?]$/.test(cue.text.trim());
    const isLastCue = i === filteredCues.length - 1;

    if (
      isLastCue ||
      segDurationMs >= 45_000 ||
      (segDurationMs >= 20_000 && isSentenceEnd) ||
      segDurationMs >= 35_000
    ) {
      const segStartSec = Math.floor(currentSegmentCues[0].start_ms / 1000);
      const segEndSec = Math.ceil(currentSegmentCues[currentSegmentCues.length - 1].end_ms / 1000);
      const text = currentSegmentCues.map((c) => c.text).join(" ");
      segments.push({
        start_seconds: segStartSec,
        end_seconds: segEndSec,
        text,
      });
      totalChars += text.length;
      currentSegmentCues = [];

      const coveredDuration = segEndSec - segments[0].start_seconds;
      if (!isLastCue) {
        if (
          coveredDuration >= MAX_OUTLINE_DURATION_SECONDS ||
          segments.length >= MAX_OUTLINE_SEGMENTS ||
          totalChars >= MAX_OUTLINE_CHARS
        ) {
          truncated = true;
          break;
        }
      }
    }
  }

  if (currentSegmentCues.length > 0 && !truncated) {
    const segStartSec = Math.floor(currentSegmentCues[0].start_ms / 1000);
    const segEndSec = Math.ceil(currentSegmentCues[currentSegmentCues.length - 1].end_ms / 1000);
    const text = currentSegmentCues.map((c) => c.text).join(" ");
    segments.push({
      start_seconds: segStartSec,
      end_seconds: segEndSec,
      text,
    });
  }

  const outlineRange = {
    start_seconds: segments[0].start_seconds,
    end_seconds: segments[segments.length - 1].end_seconds,
  };

  return {
    segments,
    truncated,
    range: outlineRange,
  };
}

export function getYoutubeVideoId(rawUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" || url.username || url.password ||
    !YOUTUBE_HOSTS.has(url.hostname.toLowerCase())
  ) return null;
  const pathParts = url.pathname.split("/").filter(Boolean);
  const id = url.hostname.toLowerCase() === "youtu.be"
    ? pathParts[0]
    : url.searchParams.get("v") ??
      (pathParts[0] === "shorts" || pathParts[0] === "embed"
        ? pathParts[1]
        : null);
  return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}

async function runYtDlp(args: string[]): Promise<{ code: number }> {
  const result = await new Deno.Command("yt-dlp", {
    args,
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).output();
  return { code: result.code };
}

async function vttFiles(directory: string, videoId: string): Promise<string[]> {
  const files: string[] = [];
  for await (const entry of Deno.readDir(directory)) {
    if (
      entry.isFile && entry.name.toLowerCase().endsWith(".vtt") &&
      entry.name.startsWith(`${videoId}.`)
    ) {
      files.push(
        `${directory}${Deno.build.os === "windows" ? "\\" : "/"}${entry.name}`,
      );
    }
  }
  return files.sort((a, b) => a.localeCompare(b));
}

export function languageFromCaptionFilename(
  path: string,
  videoId: string,
): string {
  const filename = path.split(/[\\/]/).at(-1) ?? "";
  const encodedLanguage = filename.slice(videoId.length + 1, -4);
  const language = encodedLanguage.split(".").at(-1) ?? encodedLanguage;
  return /^en(?:-[A-Za-z0-9]+)*$/i.test(language) ? language : encodedLanguage;
}

async function downloadTrack(
  videoId: string,
  url: string,
  track: CaptionTrack,
  directory: string,
) {
  await Deno.mkdir(directory, { recursive: true });
  const outputTemplate = `${directory}${
    Deno.build.os === "windows" ? "\\" : "/"
  }%(id)s.%(language)s.%(ext)s`;
  const trackFlag = track === "manual" ? "--write-subs" : "--write-auto-subs";
  const result = await runYtDlp([
    "--no-playlist",
    "--skip-download",
    "--sub-langs",
    "en,en-US,en-GB",
    "--sub-format",
    "vtt",
    trackFlag,
    "--output",
    outputTemplate,
    url,
  ]);
  const files = await vttFiles(directory, videoId);
  return { ...result, files };
}

export async function lookupYoutubeCaptionWindows(
  url: string,
  query: string,
  range?: { start: number; end: number },
): Promise<CaptionLookupResult> {
  const videoId = getYoutubeVideoId(url);
  if (!videoId) {
    return { ok: false, video_id: "", reason: "caption_download_failed" };
  }

  let tempDir: string | null = null;
  let response: CaptionLookupResult | undefined;
  let cleanupFailed = false;
  try {
    tempDir = await Deno.makeTempDir({ prefix: "corelia-youtube-captions-" });
    let chosen:
      | { file: string; track: CaptionTrack; cues: CaptionCue[] }
      | undefined;
    let downloadFailure = false;
    for (const track of ["manual", "auto"] as const) {
      const directory = `${tempDir}${
        Deno.build.os === "windows" ? "\\" : "/"
      }${track}`;
      let result: Awaited<ReturnType<typeof downloadTrack>>;
      try {
        result = await downloadTrack(videoId, url, track, directory);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) {
          response = {
            ok: false,
            video_id: videoId,
            reason: "yt_dlp_not_found",
          };
          break;
        }
        throw error;
      }
      if (result.files.length > 0) {
        const preferred = result.files.find((file) =>
          languageFromCaptionFilename(file, videoId).toLowerCase() === "en"
        ) ?? result.files[0];
        const cues = parseWebVtt(await Deno.readTextFile(preferred));
        if (cues.length > 0) {
          chosen = { file: preferred, track, cues };
          break;
        }
      }
      downloadFailure ||= result.code !== 0;
    }

    if (!response && !chosen) {
      response = {
        ok: false,
        video_id: videoId,
        reason: downloadFailure
          ? "caption_download_failed"
          : "english_captions_unavailable",
      };
    } else if (chosen) {
      const language = languageFromCaptionFilename(chosen.file, videoId);
      if (range) {
        const window = await captionWindowForRange(chosen.cues, range.start, range.end);
        response = {
          ok: true,
          video_id: videoId,
          language,
          track: chosen.track,
          matches: window ? [window] : [],
          ...(window ? {} : { reason: "range_has_no_captions" as const }),
        };
      } else {
        const matches = await findCaptionWindows(chosen.cues, query);
        response = {
          ok: true,
          video_id: videoId,
          language,
          track: chosen.track,
          matches,
          ...(matches.length === 0
            ? { reason: "captions_do_not_match_query" as const }
            : {}),
        };
      }
    }
  } catch (error) {
    response = {
      ok: false,
      video_id: videoId,
      reason: error instanceof Error && error.message.includes("yt-dlp")
        ? "yt_dlp_not_found"
        : "caption_download_failed",
    };
  } finally {
    if (tempDir) {
      try {
        await Deno.remove(tempDir, { recursive: true });
      } catch {
        cleanupFailed = true;
      }
    }
  }

  if (cleanupFailed) {
    return { ok: false, video_id: videoId, reason: "temporary_cleanup_failed" };
  }
  return response ??
    { ok: false, video_id: videoId, reason: "caption_download_failed" };
}

export async function fetchVideoDuration(url: string): Promise<number | null> {
  try {
    const result = await new Deno.Command("yt-dlp", {
      args: ["--no-playlist", "--skip-download", "--print", "%(duration)s", url],
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    if (result.code !== 0) return null;
    const text = new TextDecoder().decode(result.stdout).trim();
    const parsed = Number(text);
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
  } catch {
    return null;
  }
}

export async function lookupYoutubeCaptionOutline(
  url: string,
  range?: { start: number; end: number },
): Promise<CaptionOutlineResult> {
  const videoId = getYoutubeVideoId(url);
  if (!videoId) {
    return { ok: false, video_id: "", reason: "caption_download_failed" };
  }

  let tempDir: string | null = null;
  let response: CaptionOutlineResult | undefined;
  let cleanupFailed = false;
  try {
    tempDir = await Deno.makeTempDir({ prefix: "corelia-youtube-captions-" });
    let chosen:
      | { file: string; track: CaptionTrack; cues: CaptionCue[] }
      | undefined;
    let downloadFailure = false;
    for (const track of ["manual", "auto"] as const) {
      const directory = `${tempDir}${
        Deno.build.os === "windows" ? "\\" : "/"
      }${track}`;
      let result: Awaited<ReturnType<typeof downloadTrack>>;
      try {
        result = await downloadTrack(videoId, url, track, directory);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) {
          response = {
            ok: false,
            video_id: videoId,
            reason: "yt_dlp_not_found",
          };
          break;
        }
        throw error;
      }
      if (result.files.length > 0) {
        const preferred = result.files.find((file) =>
          languageFromCaptionFilename(file, videoId).toLowerCase() === "en"
        ) ?? result.files[0];
        const cues = parseWebVtt(await Deno.readTextFile(preferred));
        if (cues.length > 0) {
          chosen = { file: preferred, track, cues };
          break;
        }
      }
      downloadFailure ||= result.code !== 0;
    }

    if (!response && !chosen) {
      response = {
        ok: false,
        video_id: videoId,
        reason: downloadFailure
          ? "caption_download_failed"
          : "english_captions_unavailable",
      };
    } else if (chosen) {
      const language = languageFromCaptionFilename(chosen.file, videoId);
      const metadataDuration = await fetchVideoDuration(url);
      const lastCueSeconds = chosen.cues.length > 0
        ? Math.ceil(chosen.cues[chosen.cues.length - 1].end_ms / 1000)
        : 0;
      const duration_seconds = metadataDuration ?? lastCueSeconds;
      const duration_source = metadataDuration ? "metadata" as const : "last_cue" as const;

      const outline = buildCaptionOutline(chosen.cues, range);
      if (!outline) {
        response = {
          ok: true,
          video_id: videoId,
          language,
          track: chosen.track,
          duration_seconds,
          duration_source,
          segments: [],
          truncated: false,
          reason: "range_has_no_captions",
        };
      } else {
        response = {
          ok: true,
          video_id: videoId,
          language,
          track: chosen.track,
          duration_seconds,
          duration_source,
          segments: outline.segments,
          truncated: outline.truncated,
          range: outline.range,
        };
      }
    }
  } catch (error) {
    response = {
      ok: false,
      video_id: videoId,
      reason: error instanceof Error && error.message.includes("yt-dlp")
        ? "yt_dlp_not_found"
        : "caption_download_failed",
    };
  } finally {
    if (tempDir) {
      try {
        await Deno.remove(tempDir, { recursive: true });
      } catch {
        cleanupFailed = true;
      }
    }
  }

  if (cleanupFailed) {
    return { ok: false, video_id: videoId, reason: "temporary_cleanup_failed" };
  }
  return response ??
    { ok: false, video_id: videoId, reason: "caption_download_failed" };
}

export function computeSampleTimestamps(
  startSec: number,
  endSec: number,
  count = 4,
): number[] {
  const safeStart = Math.max(0, Math.floor(startSec));
  const clampedCount = Math.max(1, Math.min(6, Math.round(count)));
  if (endSec <= safeStart) return [safeStart];

  const span = endSec - safeStart;
  const margin = span >= 20 ? Math.max(1, Math.floor(span * 0.05)) : 0;
  const lo = safeStart + margin;
  const hi = Math.max(lo, Math.floor(endSec) - margin - 2);

  if (clampedCount === 1 || hi <= lo) {
    return [Math.floor((lo + hi) / 2)];
  }

  const out: number[] = [];
  for (let i = 0; i < clampedCount; i++) {
    const t = Math.round(lo + ((hi - lo) * i) / (clampedCount - 1));
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

export interface StoryboardTileSelection {
  url: string;
  width: number;
  height: number;
  x: number;
  y: number;
}

interface StoryboardFragment {
  url: string;
  duration: number;
}

interface StoryboardFormat {
  format_id: string;
  width: number;
  height: number;
  columns: number;
  rows: number;
  fragments: StoryboardFragment[];
}

/**
 * Selects the highest-resolution YouTube storyboard sprite tile covering `timestampSeconds`.
 */
export function selectStoryboardTile(
  formats: unknown,
  timestampSeconds: number,
): StoryboardTileSelection | null {
  if (!Array.isArray(formats)) return null;

  const candidates: StoryboardFormat[] = [];
  for (const item of formats) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.format_id !== "string" || !rec.format_id.startsWith("sb")) continue;
    if (
      typeof rec.width !== "number" ||
      !Number.isFinite(rec.width) ||
      rec.width <= 0 ||
      typeof rec.height !== "number" ||
      !Number.isFinite(rec.height) ||
      rec.height <= 0 ||
      typeof rec.columns !== "number" ||
      !Number.isFinite(rec.columns) ||
      rec.columns <= 0 ||
      typeof rec.rows !== "number" ||
      !Number.isFinite(rec.rows) ||
      rec.rows <= 0 ||
      !Array.isArray(rec.fragments) ||
      rec.fragments.length === 0
    ) {
      continue;
    }

    const validFragments: StoryboardFragment[] = [];
    for (const rawFrag of rec.fragments) {
      if (!rawFrag || typeof rawFrag !== "object") continue;
      const frag = rawFrag as Record<string, unknown>;
      if (
        typeof frag.url === "string" &&
        frag.url.length > 0 &&
        typeof frag.duration === "number" &&
        Number.isFinite(frag.duration) &&
        frag.duration > 0
      ) {
        validFragments.push({ url: frag.url, duration: frag.duration });
      }
    }
    if (validFragments.length === 0) continue;

    candidates.push({
      format_id: rec.format_id,
      width: rec.width,
      height: rec.height,
      columns: rec.columns,
      rows: rec.rows,
      fragments: validFragments,
    });
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => b.width * b.height - a.width * a.height);
  const best = candidates[0];

  let elapsed = 0;
  let chosen = best.fragments[best.fragments.length - 1];
  let chosenStart = 0;
  for (let i = 0; i < best.fragments.length; i++) {
    const frag = best.fragments[i];
    if (elapsed + frag.duration > timestampSeconds || i === best.fragments.length - 1) {
      chosen = frag;
      chosenStart = elapsed;
      break;
    }
    elapsed += frag.duration;
  }

  const tilesPerSheet = best.columns * best.rows;
  const fullSheetDuration =
    best.fragments[0].duration > 0 ? best.fragments[0].duration : chosen.duration;
  const tileDuration = fullSheetDuration / tilesPerSheet;
  const maxOffset = Math.max(0, chosen.duration - 0.001);
  const localOffset = Math.max(0, Math.min(maxOffset, timestampSeconds - chosenStart));
  const tileIdx = Math.max(
    0,
    Math.min(tilesPerSheet - 1, Math.floor(localOffset / tileDuration)),
  );
  const col = tileIdx % best.columns;
  const row = Math.floor(tileIdx / best.columns);

  return {
    url: chosen.url,
    width: best.width,
    height: best.height,
    x: col * best.width,
    y: row * best.height,
  };
}

async function fetchYoutubeMetadataJson(
  url: string,
): Promise<{ duration_seconds?: number; formats?: unknown } | null> {
  const result = await new Deno.Command("yt-dlp", {
    args: [
      "--no-warnings",
      "-q",
      "--no-playlist",
      "--skip-download",
      "-J",
      url,
    ],
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  if (!result.success) return null;
  const stdoutText = new TextDecoder().decode(result.stdout).trim();
  if (!stdoutText) return null;
  try {
    const parsed = JSON.parse(stdoutText) as {
      duration?: unknown;
      formats?: unknown;
    };
    const duration_seconds =
      typeof parsed.duration === "number" && Number.isFinite(parsed.duration) && parsed.duration > 0
        ? Math.floor(parsed.duration)
        : undefined;
    return {
      ...(duration_seconds !== undefined ? { duration_seconds } : {}),
      formats: parsed.formats,
    };
  } catch {
    return null;
  }
}

export async function extractYoutubeVideoFrames(
  url: string,
  options?: {
    range?: { start: number; end: number };
    count?: number;
    outDir?: string;
  },
): Promise<VideoFramesResult> {
  const videoId = getYoutubeVideoId(url);
  if (!videoId) {
    return { ok: false, video_id: "", reason: "frame_extraction_failed" };
  }

  try {
    const ffCheck = await new Deno.Command("ffmpeg", {
      args: ["-version"],
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).output();
    if (!ffCheck.success) {
      return { ok: false, video_id: videoId, reason: "ffmpeg_not_found" };
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return { ok: false, video_id: videoId, reason: "ffmpeg_not_found" };
    }
    return { ok: false, video_id: videoId, reason: "ffmpeg_not_found" };
  }

  let metadata: { duration_seconds?: number; formats?: unknown } | null = null;
  try {
    metadata = await fetchYoutubeMetadataJson(url);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return { ok: false, video_id: videoId, reason: "yt_dlp_not_found" };
    }
  }

  const durationSeconds = metadata?.duration_seconds ?? (await fetchVideoDuration(url));
  if (!options?.range && !durationSeconds) {
    return { ok: false, video_id: videoId, reason: "duration_unavailable" };
  }

  const startSeconds = options?.range?.start ?? 0;
  const endSeconds = options?.range?.end ?? durationSeconds!;
  const timestamps = computeSampleTimestamps(
    startSeconds,
    endSeconds,
    options?.count ?? 4,
  );

  const sep = Deno.build.os === "windows" ? "\\" : "/";
  const outDir = options?.outDir
    ? options.outDir
    : await Deno.makeTempDir({ prefix: `corelia-yt-frames-${videoId}-` });
  await Deno.mkdir(outDir, { recursive: true });

  const frames: VideoFrameSample[] = [];
  const sheetCache = new Map<string, string>();
  let sheetCounter = 0;

  if (metadata?.formats) {
    try {
      for (const t of timestamps) {
        const tile = selectStoryboardTile(metadata.formats, t);
        if (!tile) continue;

        let sheetPath = sheetCache.get(tile.url);
        if (!sheetPath) {
          const resp = await fetch(tile.url);
          if (!resp.ok) continue;
          const sheetBytes = new Uint8Array(await resp.arrayBuffer());
          if (sheetBytes.length === 0) continue;
          sheetPath = `${outDir}${sep}sheet-${sheetCounter++}.jpg`;
          await Deno.writeFile(sheetPath, sheetBytes);
          sheetCache.set(tile.url, sheetPath);
        }

        const jpgPath = `${outDir}${sep}frame-${t}.jpg`;
        const ff = await new Deno.Command("ffmpeg", {
          args: [
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-i",
            sheetPath,
            "-vf",
            `crop=${tile.width}:${tile.height}:${tile.x}:${tile.y}`,
            "-frames:v",
            "1",
            "-q:v",
            "3",
            jpgPath,
          ],
          stdin: "null",
          stdout: "null",
          stderr: "null",
        }).output();
        if (!ff.success) continue;

        const bytes = await Deno.readFile(jpgPath);
        if (bytes.length === 0) continue;
        frames.push({
          seconds: t,
          path: jpgPath,
          bytes: bytes.length,
          sha256: await sha256Bytes(bytes),
        });
      }
    } catch {
      // Fall back to download-sections loop below if storyboard extraction fails
    } finally {
      for (const sheetPath of sheetCache.values()) {
        try {
          await Deno.remove(sheetPath);
        } catch {
          // Ignore missing temp sheet
        }
      }
    }
  }

  if (frames.length === 0) {
    for (const t of timestamps) {
      const clipEnd = Math.max(t + 2, Math.min(endSeconds, t + 2));
      const clipPath = `${outDir}${sep}clip-${t}.mp4`;
      const jpgPath = `${outDir}${sep}frame-${t}.jpg`;
      try {
        const dl = await new Deno.Command("yt-dlp", {
          args: [
            "--no-warnings",
            "-q",
            "--no-playlist",
            "-f",
            "133/160/worst[vcodec!=none]",
            "--download-sections",
            `*${t}-${clipEnd}`,
            "-o",
            clipPath,
            url,
          ],
          stdin: "null",
          stdout: "null",
          stderr: "null",
        }).output();
        if (!dl.success) continue;

        const ff = await new Deno.Command("ffmpeg", {
          args: [
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-i",
            clipPath,
            "-vf",
            "select=eq(n\\,0)",
            "-vframes",
            "1",
            "-q:v",
            "4",
            jpgPath,
          ],
          stdin: "null",
          stdout: "null",
          stderr: "null",
        }).output();
        if (!ff.success) continue;

        const bytes = await Deno.readFile(jpgPath);
        if (bytes.length === 0) continue;
        frames.push({
          seconds: t,
          path: jpgPath,
          bytes: bytes.length,
          sha256: await sha256Bytes(bytes),
        });
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) {
          return { ok: false, video_id: videoId, reason: "yt_dlp_not_found" };
        }
      } finally {
        try {
          await Deno.remove(clipPath);
        } catch {
          // Ignore missing temp clip
        }
      }
    }
  }

  return {
    ok: frames.length > 0,
    video_id: videoId,
    ...(durationSeconds ? { duration_seconds: durationSeconds } : {}),
    range: { start_seconds: startSeconds, end_seconds: endSeconds },
    out_dir: outDir,
    frames,
    ...(frames.length === 0 ? { reason: "frame_extraction_failed" as const } : {}),
  };
}

function readOption(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

async function main(args: string[]) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      "Usage: deno run -A --no-config scripts/studio/youtube-captions.ts --url <YouTube URL> --query <lesson title and outcomes>\n" +
        "       deno run -A --no-config scripts/studio/youtube-captions.ts --url <YouTube URL> --range <start>-<end>   (evidence for a segment chosen from the transcript)\n" +
        "       deno run -A --no-config scripts/studio/youtube-captions.ts --url <YouTube URL> --outline [--range <start>-<end>]   (read video outline and duration for research)\n" +
        "       deno run -A --no-config scripts/studio/youtube-captions.ts --url <YouTube URL> --frames [--range <start>-<end>] [--count <1-6>] [--out-dir <dir>]   (extract keyframes for visual check)",
    );
    return;
  }
  const outline = args.includes("--outline");
  const framesMode = args.includes("--frames");
  const url = readOption(args, "--url");
  const query = readOption(args, "--query");
  const rangeText = readOption(args, "--range");
  const countText = readOption(args, "--count");
  const outDir = readOption(args, "--out-dir");
  const range = rangeText?.match(/^(\d+)-(\d+)$/);
  const rangeValue = range && Number(range[2]) > Number(range[1])
    ? { start: Number(range[1]), end: Number(range[2]) }
    : undefined;

  if (framesMode) {
    if (!url || (rangeText && !rangeValue)) {
      console.log(
        JSON.stringify({
          ok: false,
          video_id: "",
          reason: "usage: provide --url and --frames [--range <start>-<end>] [--count <1-6>] [--out-dir <dir>]",
        }),
      );
      return;
    }
    const parsedCount = countText ? Number(countText) : 4;
    const count = Number.isFinite(parsedCount) ? parsedCount : 4;
    console.log(
      JSON.stringify(
        await extractYoutubeVideoFrames(url, {
          range: rangeValue,
          count,
          outDir,
        }),
      ),
    );
    return;
  }

  if (outline) {
    if (!url || (rangeText && !rangeValue)) {
      console.log(
        JSON.stringify({
          ok: false,
          video_id: "",
          reason: "usage: provide --url and --outline [--range <start>-<end>]",
        }),
      );
      return;
    }
    console.log(JSON.stringify(await lookupYoutubeCaptionOutline(url, rangeValue)));
    return;
  }

  if (!url || (rangeText ? !rangeValue : !query)) {
    console.log(
      JSON.stringify({
        ok: false,
        video_id: "",
        reason: "usage: provide --url and --query, or --url and --range <start>-<end>",
      }),
    );
    return;
  }
  console.log(JSON.stringify(await lookupYoutubeCaptionWindows(url, query ?? "", rangeValue)));
}

if (import.meta.main && typeof Deno !== "undefined") {
  await main(Deno.args);
}
