// Chọn khóa cần sinh ảnh bìa cho scripts/studio/backfill-covers.ts.
import { isSystemCover } from "../../supabase/functions/corelia-api/studio/cover.tsx";

export interface CoverCourseRow {
  id: string;
  slug: string;
  published: boolean;
  data: Record<string, unknown> | null;
}

function thumbnailOf(course: CoverCourseRow): string {
  return ((course.data ?? {}).thumbnail_url as string | undefined)?.trim() ?? "";
}

/**
 * Không có `targetCourseId`: khóa AI (`course_type: "ai_generated"` hoặc có trong `studio_courses`) đã publish
 * và chưa có ảnh bìa.
 * Có `targetCourseId`: đúng khóa đó, kể cả khóa không phải AI hoặc chưa publish (khóa nhập từ skill
 * course-author); ảnh bìa hệ thống cũ được sinh lại, ảnh do người upload thì giữ nguyên.
 */
export function selectCoursesForCover(
  courses: readonly CoverCourseRow[],
  studioCourseIds: ReadonlySet<string>,
  targetCourseId?: string,
): CoverCourseRow[] {
  if (targetCourseId) {
    return courses.filter((c) => c.id === targetCourseId && isSystemCover(thumbnailOf(c), c.id));
  }
  return courses.filter((c) => {
    const isAi = (c.data ?? {}).course_type === "ai_generated" || studioCourseIds.has(c.id);
    return c.published && isAi && thumbnailOf(c) === "";
  });
}
