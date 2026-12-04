// Gate 0 token cho phần video của research: chặn research chưa chạy `youtube-captions.ts`.
// Chỉ dựa vào trường có cấu trúc do script sinh (`cue_text_sha256`), không dựa vào câu chữ giải thích.

function hasCaptionHash(evidence) {
  return typeof evidence?.cue_text_sha256 === "string" && evidence.cue_text_sha256.trim() !== "";
}

/** Video (hoặc một segment của nó) có bằng chứng caption từ `youtube-captions.ts --range`. */
export function hasCaptionEvidence(video) {
  if (hasCaptionHash(video?.caption_evidence)) return true;
  return Array.isArray(video?.segments) && video.segments.some((s) => hasCaptionHash(s?.caption_evidence));
}

/**
 * Kiểm `videos` của một research (một phase hoặc cả khóa). Trả về danh sách lỗi, rỗng là đạt.
 * - Không có ứng viên video nào: chưa tìm video.
 * - Có ứng viên nhưng không ứng viên nào có `caption_evidence.cue_text_sha256`: chưa chạy kiểm caption.
 * - Ứng viên `fit: "primary"` thiếu `caption_evidence`.
 */
export function checkResearchVideoEvidence(research, label = "research") {
  const videos = Array.isArray(research?.videos) ? research.videos : [];
  if (videos.length === 0) {
    return [
      `research-video: ${label} không có ứng viên video nào (chạy \`youtube-search.ts\` theo từng topic và ghi ứng viên vào \`videos\`, kể cả ứng viên bị loại)`,
    ];
  }
  const problems = [];
  if (!videos.some(hasCaptionEvidence)) {
    problems.push(
      `research-video: ${label} có ${videos.length} ứng viên nhưng không ứng viên nào có \`caption_evidence.cue_text_sha256\` (chạy \`youtube-captions.ts --range\` cho ứng viên trước khi xếp \`fit\`)`,
    );
  }
  for (const v of videos) {
    if (v?.fit === "primary" && !hasCaptionEvidence(v)) {
      problems.push(
        `research-video: ${label} video "${String(v.video_id ?? v.youtube_id ?? v.url ?? "?")}" có fit "primary" nhưng thiếu \`caption_evidence\``,
      );
    }
  }
  return problems;
}
