import { selectCoursesForCover, type CoverCourseRow } from "./backfill-covers-select.ts";

function assertEquals<T>(actual: T, expected: T, message: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}: expected ${e}, got ${a}`);
}

const systemCover = (id: string) => `https://cdn.example/storage/v1/object/public/cdn/course-thumbnails/${id}/cover.png`;

const courses: CoverCourseRow[] = [
  { id: "ai-empty", slug: "a", published: true, data: { course_type: "ai_generated", thumbnail_url: "" } },
  { id: "studio-empty", slug: "b", published: true, data: { thumbnail_url: "" } },
  { id: "ai-unpublished", slug: "c", published: false, data: { course_type: "ai_generated", thumbnail_url: "" } },
  { id: "ai-system", slug: "d", published: true, data: { course_type: "ai_generated", thumbnail_url: systemCover("ai-system") } },
  { id: "skill-empty", slug: "e", published: false, data: { owner_type: "corelia", thumbnail_url: "" } },
  { id: "skill-system", slug: "f", published: true, data: { thumbnail_url: systemCover("skill-system") } },
  { id: "skill-manual", slug: "g", published: true, data: { thumbnail_url: "https://cdn.example/uploads/manual.png" } },
  { id: "skill-null-data", slug: "h", published: false, data: null },
];
const studioIds = new Set(["studio-empty"]);
const ids = (rows: CoverCourseRow[]) => rows.map((r) => r.id);

Deno.test("không chỉ định khóa: chỉ lấy khóa AI đã publish và chưa có ảnh bìa", () => {
  assertEquals(ids(selectCoursesForCover(courses, studioIds)), ["ai-empty", "studio-empty"], "default selection");
});

Deno.test("chỉ định khóa: lấy cả khóa không phải AI và chưa publish khi chưa có ảnh bìa", () => {
  assertEquals(ids(selectCoursesForCover(courses, studioIds, "skill-empty")), ["skill-empty"], "skill course without cover");
  assertEquals(ids(selectCoursesForCover(courses, studioIds, "skill-null-data")), ["skill-null-data"], "course with null data");
});

Deno.test("chỉ định khóa: sinh lại ảnh bìa hệ thống, giữ ảnh do người upload", () => {
  assertEquals(ids(selectCoursesForCover(courses, studioIds, "skill-system")), ["skill-system"], "system cover regenerated");
  assertEquals(ids(selectCoursesForCover(courses, studioIds, "skill-manual")), [], "manual artwork kept");
});

Deno.test("chỉ định khóa không tồn tại: không chọn khóa nào", () => {
  assertEquals(ids(selectCoursesForCover(courses, studioIds, "missing")), [], "missing course");
});
