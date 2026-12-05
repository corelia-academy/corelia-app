import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { PublicCourseCard } from "@/components/courses/PublicCourseCard";
import { createMockParticipantPreview } from "@/components/participants/participantPreview";
import { useTranslation } from "react-i18next";

import { SectionHeader } from "@/components/SectionHeader";
import { Skeleton } from "@/components/ui/skeleton";
import { coursesCatalogLessonCountsQueryOptions } from "@/features/courses/courseQueries";
import { publicInstructorCoursesQueryOptions } from "@/features/profiles/publicProfileQueries";
import type { PublicProfile } from "@/types/database";

const EMPTY_COURSES: never[] = [];

export function UserProfileCoursesSection({
  profile,
}: {
  profile: PublicProfile;
}) {
  const { t, i18n } = useTranslation("common");
  const canShow = profile.role === "instructor";
  const query = useQuery(publicInstructorCoursesQueryOptions(profile.id, canShow, i18n.language));
  const courses = query.data ?? EMPTY_COURSES;
  const courseIds = useMemo(() => courses.map((course) => course.id), [courses]);
  const lessonCountsQuery = useQuery(coursesCatalogLessonCountsQueryOptions(courseIds));
  const lessonCounts = lessonCountsQuery.data;
  const participantPreviewByCourse = useMemo(
    () => new Map(courses.map((course) => [
      course.id,
      createMockParticipantPreview(course.id),
    ])),
    [courses],
  );
  const loading = canShow && query.isPending;
  const error = query.error ? t("userProfile.errors.loadFailed") : null;

  if (!canShow) {
    return (
      <section aria-label={t("userProfile.tabs.courses")} className="flex flex-col gap-4">
        <SectionHeader title={t("userProfile.tabs.courses")} />
        <p className="text-sm text-foreground-muted">
          {t("userProfile.courses.privateByDefault")}
        </p>
      </section>
    );
  }

  if (loading) {
    return (
      <section aria-label={t("userProfile.tabs.courses")} className="flex flex-col gap-4">
        <SectionHeader title={t("userProfile.tabs.courses")} />
        <div className="grid gap-6 sm:grid-cols-2">
          <Skeleton className="h-64 w-full rounded-xl" />
          <Skeleton className="h-64 w-full rounded-xl" />
        </div>
      </section>
    );
  }

  if (error) {
    return (
      <section aria-label={t("userProfile.tabs.courses")} className="flex flex-col gap-4">
        <SectionHeader title={t("userProfile.tabs.courses")} />
        <p className="text-sm text-foreground-muted">{error}</p>
      </section>
    );
  }

  if (courses.length === 0) {
    return (
      <section aria-label={t("userProfile.tabs.courses")} className="flex flex-col gap-4">
        <SectionHeader title={t("userProfile.tabs.courses")} />
        <p className="text-sm text-foreground-muted">{t("userProfile.courses.empty")}</p>
      </section>
    );
  }

  return (
    <section aria-label={t("userProfile.tabs.courses")} className="flex flex-col gap-4">
      <SectionHeader title={t("userProfile.tabs.courses")} />

      <div className="grid gap-6 sm:grid-cols-2">
        {courses.map((c) => (
          <PublicCourseCard
            key={c.id}
            course={c}
            variant="catalog"
            lessonCount={lessonCounts?.get(c.id)}
            participantPreview={participantPreviewByCourse.get(c.id)!}
          />
        ))}
      </div>
    </section>
  );
}
