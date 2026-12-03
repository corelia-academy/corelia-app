import { useState } from "react";
import { useParams, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import {
  Briefcase,
  Building2,
  Eye,
  EyeOff,
  GraduationCap,
  Link as LinkIcon,
  Lock,
  ShieldAlert,
  User,
} from "lucide-react";
import {
  ArrowUpRight,
  DotsThree,
  ListChecks,
  PencilSimple,
  ShareFat,
} from "@phosphor-icons/react";
import { toast } from "sonner";

import { UserAvatar } from "@/components/UserAvatar";
import { AvatarAction } from "@/components/ui/avatar";
import { SectionHeader } from "@/components/SectionHeader";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuItemContent,
  DropdownMenuList,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { Separator } from "@/components/ui/separator";
import { FollowButton } from "@/components/social/FollowButton";
import { FollowerPreview } from "@/components/social/FollowerPreview";
import { FollowingListDialog } from "@/components/social/FollowingListDialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs } from "@/components/ui/tabs";
import { useAuth } from "@/stores/authStore";
import type { PublicProfile } from "@/types/database";
import { XpStatPanel } from "@/features/xp/XpStatPanel";

import { AvatarEditorModal } from "@/pages/account/AvatarSettingsRoute";
import { EditProfileModal } from "./components/EditProfileModal";
import { ProfileBio } from "./components/ProfileBio";
import { UserProfileAchievementsSection } from "./components/UserProfileAchievementsSection";
import { XpActivity } from "@/features/xp/XpActivity";
// TODO(figma-profile): Figma hồ sơ chưa có Hackathon, ẩn tạm; bật lại khi có thiết kế
// import { UserProfileContestsSection } from "./components/UserProfileContestsSection";
import { UserProfileCoursesSection } from "./components/UserProfileCoursesSection";
import { UserProfileProjectsSection } from "./components/UserProfileProjectsSection";
// TODO(figma-profile): Figma cột phải chưa có thẻ Skill, ẩn tạm; bật lại khi có thiết kế
// import { UserProfileSkillsCard } from "./components/UserProfileSkillsCard";
import { useUserProfileLayoutData } from "./hooks/useUserProfileLayoutData";
import {
  isValidHttpUrl,
  LINK_ICONS,
  LINK_NAMES,
  normalizeProfileUrlKey,
  profileTitle,
  readableProfileMarkdown,
  readableProfileText,
} from "./utils/profileDisplay";
import { usePageMeta } from "@/hooks/usePageMeta";
import {
  useDynamicPageTitle,
  usePageTitleOverride,
} from "@/components/navigation/PageTitle";

const PROFILE_TABS = ["activity", "projects", "achievements", "courses"] as const;
type ProfileTab = (typeof PROFILE_TABS)[number];

function isProfileTab(value: string | null): value is ProfileTab {
  return PROFILE_TABS.some((tab) => tab === value);
}

function formatMemberSince(value: string | null | undefined, locale: string): string {
  if (!value) return "";
  try {
    return new Intl.DateTimeFormat(locale, {
      day: "numeric",
      month: "short",
      year: "numeric",
    }).format(new Date(value));
  } catch {
    return new Date(value).toLocaleDateString();
  }
}

function ProfileCount({
  label,
  ariaLabel,
  onClick,
}: {
  label: string;
  ariaLabel: string;
  onClick?: () => void;
}) {
  if (!onClick) return <span className="px-xs text-cta-small font-cta text-foreground">{label}</span>;
  return (
    <Button type="button" variant="cta" hierarchy="tertiary" size="xsmall" onClick={onClick} aria-label={ariaLabel}>
      {label}
    </Button>
  );
}

function ProfileSidebar({
  profile,
  website,
}: {
  profile: PublicProfile;
  website: string | null;
}) {
  const { t, i18n } = useTranslation("common");
  const { t: tAccount } = useTranslation("account");
  const links = [
    ...(profile.instructor_social_links ?? []),
    ...(website ? [{ platform: "website" as const, url: website, label: t("userProfile.labels.website") }] : []),
  ].filter((link, index, all) => isValidHttpUrl(link.url) && all.findIndex((other) => normalizeProfileUrlKey(other.url) === normalizeProfileUrlKey(link.url)) === index);

  const instructorHeadline = readableProfileText(profile.instructor_headline);
  const instructorOrganization = readableProfileText(profile.instructor_organization);
  const instructorOriginLabel =
    profile.instructor_origin === "corelia"
      ? tAccount("instructorProfile.origin.corelia")
      : profile.instructor_origin === "external"
        ? tAccount("instructorProfile.origin.external")
        : null;
  const instructorDetails =
    profile.role === "instructor"
      ? [
          instructorHeadline
            ? { label: tAccount("instructorProfile.cards.headlineLabel"), value: instructorHeadline, icon: Briefcase }
            : null,
          instructorOrganization
            ? { label: tAccount("instructorProfile.cards.organizationLabel"), value: instructorOrganization, icon: Building2 }
            : null,
          instructorOriginLabel
            ? { label: tAccount("instructorProfile.cards.originLabel"), value: instructorOriginLabel, icon: GraduationCap }
            : null,
        ].filter((item): item is { label: string; value: string; icon: typeof Briefcase } => item !== null)
      : [];

  return (
    <aside className="grid grid-cols-[minmax(0,1fr)] gap-6 min-[536px]:grid-cols-2 min-[536px]:items-start min-[536px]:gap-4 lg:sticky lg:top-4 lg:col-start-2 lg:row-start-2 lg:flex lg:flex-col lg:items-stretch lg:gap-6 lg:self-start">
      <XpStatPanel userId={profile.id} />

      <section
        aria-labelledby="profile-info-title"
        className="flex flex-col gap-2.5 rounded-2xl border border-border px-4 pb-4 pt-3"
      >
        <SectionHeader
          className="gap-2"
          titleId="profile-info-title"
          icon={<ListChecks aria-hidden weight="duotone" className="size-5 shrink-0 text-foreground-muted" />}
          title={t("userProfile.info.title")}
        />

        <div className="flex flex-col gap-6">
          {instructorDetails.length ? (
            <dl className="flex flex-col gap-4">
              {instructorDetails.map(({ label, value, icon: Icon }) => (
                <div key={label} className="flex flex-col gap-1.5 [overflow-wrap:anywhere]">
                  <dt className="text-title-medium text-foreground-subtle">{label}</dt>
                  <dd className="flex items-start gap-2 text-body-medium text-foreground">
                    <Icon className="mt-0.5 size-4 shrink-0 text-foreground-muted" aria-hidden />
                    <span>{value}</span>
                  </dd>
                </div>
              ))}
            </dl>
          ) : null}

          {links.length ? (
            <div className="flex flex-col gap-2.5">
              <p className="text-title-medium text-foreground-subtle">
                {t("userProfile.info.links")}
              </p>
              {links.map((link) => {
                const Icon = LINK_ICONS[link.platform];
                return (
                  <a
                    key={link.url}
                    href={link.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex min-w-0 items-center gap-2 text-body-medium text-foreground hover:underline"
                  >
                    {Icon ? <Icon aria-hidden weight="duotone" className="size-5 shrink-0" /> : <LinkIcon aria-hidden className="size-5 shrink-0" />}
                    <span className="min-w-0 flex-1 truncate">
                      {link.label?.trim() || LINK_NAMES[link.platform] || new URL(link.url).hostname.replace(/^www\./, "")}
                    </span>
                    <ArrowUpRight aria-hidden className="size-3 shrink-0 text-foreground-muted" />
                  </a>
                );
              })}
            </div>
          ) : null}

          <div className="flex flex-col gap-2.5">
            <p className="text-title-medium text-foreground-subtle">
              {t("userProfile.labels.memberSince")}
            </p>
            <p className="text-body-medium text-foreground">
              {formatMemberSince(
                profile.created_at,
                i18n.resolvedLanguage ?? i18n.language,
              )}
            </p>
          </div>
        </div>
      </section>
    </aside>
  );
}

export default function UserProfileLayout() {
  const { t } = useTranslation("common");
  const { handle } = useParams<{ handle: string }>();
  const { user, profile: currentUserProfile } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedTab = searchParams.get("tab");
  const setActiveTab = (next: ProfileTab) =>
    setSearchParams((previous) => {
      const params = new URLSearchParams(previous);
      if (next === "activity") params.delete("tab");
      else params.set("tab", next);
      return params;
    });
  const {
    profile: fetchedProfile,
    followingProfileCount,
    loading,
    error,
  } = useUserProfileLayoutData(handle);

  const isSelf = Boolean(user && fetchedProfile && user.id === fetchedProfile.id);
  const [previewAsGuest, setPreviewAsGuest] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [editSession, setEditSession] = useState(0);
  const [avatarOpen, setAvatarOpen] = useState(false);
  const [avatarSession, setAvatarSession] = useState(0);
  const openAvatarEditor = () => {
    setAvatarSession((n) => n + 1);
    setAvatarOpen(true);
  };
  const openEditProfile = () => {
    setEditSession((n) => n + 1);
    setEditOpen(true);
  };
  const [followerDialogOpen, setFollowerDialogOpen] = useState(false);
  const [followingDialogOpen, setFollowingDialogOpen] = useState(false);
  const [followerCountOverride, setFollowerCountOverride] = useState<{
    profileId: string;
    count: number;
  } | null>(null);
  const effectiveIsSelf = isSelf && !previewAsGuest;
  const profile = (effectiveIsSelf && currentUserProfile ? currentUserProfile : fetchedProfile) as PublicProfile | null;
  const canViewContent = Boolean(profile && (profile.profile_public || effectiveIsSelf));
  const followerCount =
    followerCountOverride && followerCountOverride.profileId === profile?.id
      ? followerCountOverride.count
      : Number(profile?.follower_count ?? 0);

  const isInstructor = profile?.role === "instructor";
  const website = isInstructor
    ? profile?.instructor_website?.trim() || profile?.website?.trim() || null
    : profile?.website?.trim() || profile?.instructor_website?.trim() || null;
  // `bio` 1 dòng dùng cho thẻ meta SEO; `bioMarkdown` giữ xuống dòng cho phần hiển thị Hero
  const bio = isInstructor
    ? readableProfileText(profile?.instructor_bio) || readableProfileText(profile?.bio)
    : readableProfileText(profile?.bio) || readableProfileText(profile?.instructor_bio);
  const bioMarkdown = isInstructor
    ? readableProfileMarkdown(profile?.instructor_bio) || readableProfileMarkdown(profile?.bio)
    : readableProfileMarkdown(profile?.bio) || readableProfileMarkdown(profile?.instructor_bio);
  const activeTab: ProfileTab =
    isProfileTab(requestedTab) && (requestedTab !== "courses" || isInstructor)
      ? requestedTab
      : "activity";

  usePageTitleOverride(!loading && !profile ? "notFound" : null);
  useDynamicPageTitle(profile ? profileTitle(profile) : null);

  usePageMeta({
    title: profile ? profileTitle(profile) : undefined,
    description: bio ?? undefined,
    url: window.location.href,
  });

  const onShare = () => {
    const url = `${window.location.origin}${window.location.pathname}`;
    void navigator.clipboard.writeText(url).then(
      () => toast.success(t("userProfile.actions.shareCopied")),
      () => toast.error(t("userProfile.actions.shareCopyFailed")),
    );
  };

  // Hàng người theo dõi dùng ở hai vị trí: dưới tên (điện thoại) và dưới nhóm nút (từ 768px)
  const renderCounts = (className: string) =>
    !loading && profile ? (
      <div className={cn("h-6 items-center gap-2.5", className)}>
        <ProfileCount
          label={t("userProfile.counts.followers", { value: followerCount })}
          ariaLabel={t("userProfile.actions.viewFollowers")}
          onClick={profile.profile_public ? () => setFollowerDialogOpen(true) : undefined}
        />
        <Separator orientation="vertical" className="border-border" aria-hidden="true" />
        <ProfileCount
          label={t("userProfile.counts.following", { value: followingProfileCount })}
          ariaLabel={t("userProfile.actions.viewFollowing")}
          onClick={profile.profile_public ? () => setFollowingDialogOpen(true) : undefined}
        />
      </div>
    ) : null;

  return (
    <div className="container-app pb-6 pt-0 sm:py-8 lg:py-10">
      <section>
        <div className="relative h-40 overflow-hidden rounded-2xl bg-profile-cover-surface sm:h-56 lg:h-[280px]">
          <div
            aria-hidden
            className="absolute inset-0 bg-gradient-to-b from-profile-cover-surface/0 to-profile-cover-fade"
          />
          {/* TODO(figma-cover): chưa có cột ảnh bìa trong DB; hiện chỉ là khung giữ chỗ */}
          {!loading && effectiveIsSelf ? (
            <div className="relative flex h-full flex-col items-center justify-center text-center">
              <p className="text-cta-medium font-cta text-foreground">
                {t("userProfile.cover.add")}
              </p>
              <p className="text-cta-medium font-cta text-profile-cover-hint">(1080 x 280)</p>
            </div>
          ) : null}
        </div>

        <div className="px-4 sm:px-8">
          <div className="flex items-start justify-between gap-3">
            <div className="relative -mt-20 size-[120px]">
              {loading ? (
                <Skeleton className="size-[120px] rounded-full" />
              ) : (
                <UserAvatar
                  userId={profile?.id}
                  avatarUrl={profile?.avatar_url}
                  avatarSeed={profile?.avatar_seed}
                  avatarConfig={profile?.avatar_config}
                  alt={profile ? profileTitle(profile) : ""}
                  fallback={<User className="size-7" aria-hidden />}
                  size="5XLarge"
                  className="rounded-full"
                  imageClassName="rounded-full"
                  fallbackClassName="rounded-full"
                >
                  {effectiveIsSelf ? (
                    <AvatarAction
                      kind="edit"
                      aria-label={t("userProfile.actions.editAvatar")}
                      onClick={openAvatarEditor}
                    />
                  ) : null}
                </UserAvatar>
              )}
            </div>
            {!loading && profile && effectiveIsSelf ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button type="button" variant="cta" hierarchy="tertiary" size="small" iconOnly className="-mb-2 mt-1 min-[520px]:hidden" aria-label={t("userProfile.actions.more")}>
                      <DotsThree aria-hidden weight="bold" />
                    </Button>
                  }
                />
                <DropdownMenuContent layout="multiple-list" align="end" className="w-max min-w-[200px] max-w-(--available-width)">
                  <DropdownMenuList>
                    <DropdownMenuItem size="large" onClick={() => setPreviewAsGuest(true)}>
                      <DropdownMenuItemContent leading={<Eye className="size-5" aria-hidden />}>
                        {t("userProfile.actions.previewAsGuest")}
                      </DropdownMenuItemContent>
                    </DropdownMenuItem>
                    <DropdownMenuItem size="large" onClick={openEditProfile}>
                      <DropdownMenuItemContent leading={<PencilSimple className="size-5" weight="duotone" aria-hidden />}>
                        {t("userProfile.actions.editProfile")}
                      </DropdownMenuItemContent>
                    </DropdownMenuItem>
                    <DropdownMenuItem size="large" onClick={onShare}>
                      <DropdownMenuItemContent leading={<ShareFat className="size-5" weight="duotone" aria-hidden />}>
                        {t("userProfile.actions.share")}
                      </DropdownMenuItemContent>
                    </DropdownMenuItem>
                  </DropdownMenuList>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </div>

          <div className="mt-5 flex flex-col gap-4 md:flex-row md:items-start md:justify-between md:gap-6">
            <div className="min-w-0 md:flex-1">
              {loading ? (
                <>
                  <Skeleton className="h-8 w-64 max-w-full rounded" />
                  <Skeleton className="mt-3 h-12 w-full max-w-lg rounded" />
                </>
              ) : profile ? (
                <>
                  <div className="flex flex-wrap items-center gap-2.5">
                    <h1 data-profile-title className="text-heading-large font-display text-foreground [overflow-wrap:anywhere]">
                      {profileTitle(profile)}
                    </h1>
                    {isInstructor ? (
                      <Badge variant="outline" size="small" color="primary">
                        {t("userProfile.overview.instructorHeadlineFallback")}
                      </Badge>
                    ) : null}
                  </div>
                  {renderCounts("-ml-xs mt-3 flex md:hidden")}
                  {bioMarkdown ? (
                    <ProfileBio key={profile.id} content={bioMarkdown} />
                  ) : null}
                </>
              ) : (
                <p className="text-sm text-foreground-muted">
                  {t("userProfile.errors.notFound")}
                </p>
              )}
            </div>

            <div className="flex min-w-0 flex-col gap-3 md:items-end">
              {/* Hồ sơ của mình: dưới 520px, 3 nút chuyển vào menu "…" cạnh avatar */}
              <div className={cn("items-center gap-4 md:justify-end", effectiveIsSelf ? "hidden min-[520px]:flex" : "flex flex-wrap")}>
                {loading ? <Skeleton className="h-8 w-36 rounded" /> : null}

                {/* Ngoài phạm vi: Figma không có nút "Xem tư cách khách"; giữ tạm để không mất chức năng */}
                {!loading && profile && isSelf ? (
                  <Button
                    variant="cta"
                    hierarchy="tertiary"
                    size="small"
                    onClick={() => setPreviewAsGuest(!previewAsGuest)}
                    aria-label={previewAsGuest ? t("userProfile.actions.exitPreview") : undefined}
                    className={previewAsGuest
                      ? "fixed right-2 top-20 z-50 max-w-[calc(100vw-1rem)] gap-1 border border-primary bg-surface-base px-2 text-xs text-primary shadow-lg hover:bg-primary/10 hover:text-primary sm:right-3"
                      : "text-foreground-muted"
                    }
                  >
                    {previewAsGuest ? (
                      <>
                        <EyeOff className="size-3.5" aria-hidden />
                        <span className="sr-only sm:not-sr-only">
                          {t("userProfile.actions.exitPreviewShort")}
                        </span>
                      </>
                    ) : (
                      <><Eye className="size-4" aria-hidden />{t("userProfile.actions.previewAsGuest", "Xem tư cách khách")}</>
                    )}
                  </Button>
                ) : null}

                {!loading && profile && effectiveIsSelf ? (
                  <Button
                    variant="cta"
                    hierarchy="primary"
                    size="small"
                    onClick={openEditProfile}
                  >
                    {t("userProfile.actions.editProfile")}
                  </Button>
                ) : null}
                {!loading && profile && !isSelf && profile.profile_public ? (
                  <FollowButton
                    subject={{ type: "user", id: profile.id }}
                    followerCount={followerCount}
                    size="small"
                    onFollowerCountChange={(count) =>
                      setFollowerCountOverride({ profileId: profile.id, count })
                    }
                  />
                ) : null}
                {!loading && profile ? (
                  <Button
                    type="button"
                    variant="cta"
                    hierarchy="tertiary"
                    size="small"
                    iconOnly
                    aria-label={t("userProfile.actions.share")}
                    onClick={onShare}
                  >
                    <ShareFat aria-hidden />
                  </Button>
                ) : null}
              </div>

              {renderCounts("hidden md:flex")}
              {!loading && profile?.profile_public ? (
                <>
                  <FollowerPreview
                    subject={{ type: "user", id: profile.id }}
                    totalCount={followerCount}
                    showSummary={false}
                    open={followerDialogOpen}
                    onOpenChange={setFollowerDialogOpen}
                  />
                  <FollowingListDialog
                    userId={profile.id}
                    open={followingDialogOpen}
                    onOpenChange={setFollowingDialogOpen}
                  />
                </>
              ) : null}
              {!loading && profile && effectiveIsSelf ? (
                <>
                  <EditProfileModal
                    key={editSession}
                    open={editOpen}
                    onOpenChange={setEditOpen}
                    onEditAvatar={openAvatarEditor}
                  />
                  <AvatarEditorModal key={`avatar-${avatarSession}`} open={avatarOpen} onOpenChange={setAvatarOpen} />
                </>
              ) : null}
            </div>
          </div>
        </div>
      </section>

      <div className="mt-8">
        {loading ? (
          <div className="space-y-3">
            <Skeleton className="h-24 w-full rounded-md" />
            <Skeleton className="h-24 w-full rounded-md" />
          </div>
        ) : error ? (
          <div className="flex flex-col items-center gap-3 py-14 text-center">
            <div className="flex size-12 items-center justify-center rounded-full bg-surface-raised">
              <ShieldAlert className="size-6 text-foreground-subtle" aria-hidden />
            </div>
            <div className="max-w-lg">
              <p className="text-sm font-medium text-foreground">{error}</p>
              <p className="mt-1 text-xs text-foreground-muted">
                {t("userProfile.errors.tryAnother")}
              </p>
            </div>
          </div>
        ) : profile ? (
          canViewContent ? (
            <Tabs.Root
              className="pt-5"
              value={activeTab}
              onValueChange={(value) => {
                if (isProfileTab(value) && (value !== "courses" || isInstructor)) {
                  setActiveTab(value);
                }
              }}
            >
              {/* Như trang chủ: trên điện thoại khối XP và liên kết đứng trước nội dung; từ lg nằm ở cột phải */}
              <div className="grid grid-cols-[minmax(0,1fr)] gap-y-8 lg:grid-cols-[minmax(0,1fr)_280px] lg:gap-x-12">
                <ProfileSidebar profile={profile} website={website} />
                <Tabs.List activateOnFocus level="3a" className="gap-2 lg:col-span-2 lg:row-start-1" aria-label={t("userProfile.tabs.label")}>
                  <Tabs.Tab value="activity">{t("userProfile.tabs.activity")}</Tabs.Tab>
                  <Tabs.Tab value="projects">{t("userProfile.tabs.projects")}</Tabs.Tab>
                  <Tabs.Tab value="achievements">{t("userProfile.tabs.achievementsTab")}</Tabs.Tab>
                  {isInstructor ? (
                    <Tabs.Tab value="courses">{t("userProfile.tabs.courses")}</Tabs.Tab>
                  ) : null}
                </Tabs.List>
                <div className="min-w-0 lg:col-start-1 lg:row-start-2">
                  <Tabs.Panel value="activity">
                    <XpActivity userId={profile.id} own={effectiveIsSelf} />
                  </Tabs.Panel>
                  <Tabs.Panel value="projects">
                    <UserProfileProjectsSection profile={profile} isSelf={effectiveIsSelf} />
                  </Tabs.Panel>
                  <Tabs.Panel value="achievements">
                    <UserProfileAchievementsSection isSelf={effectiveIsSelf} profileId={profile.id} />
                    {/* TODO(figma-milestones): khối mốc feed ẩn vì Figma đã chia về Projects/Activity/Achievements;
                        bật lại bằng: <UserProfileActivitySection profile={profile} /> (nhớ import lại) */}
                  </Tabs.Panel>
                  {isInstructor ? (
                    <Tabs.Panel value="courses">
                      <UserProfileCoursesSection profile={profile} />
                    </Tabs.Panel>
                  ) : null}
                  {/* TODO(figma-profile): Figma chưa có Hackathon, ẩn tạm; bật lại khi có thiết kế
                  <UserProfileContestsSection profile={profile} isSelf={effectiveIsSelf} />
                  */}
                </div>
              </div>
            </Tabs.Root>
          ) : (
            <div className="space-y-6">
              <div className="rounded-2xl border border-border-subtle bg-surface-base p-8 text-center shadow-card">
                <div className="mx-auto flex size-12 items-center justify-center rounded-full bg-surface-raised">
                  <Lock className="size-5 text-foreground-subtle" aria-hidden />
                </div>
                <h3 className="mt-4 text-heading-small font-display text-foreground">
                  {t("userProfile.private.title")}
                </h3>
                <p className="mt-2 text-sm text-foreground-muted max-w-sm mx-auto">
                  {t("userProfile.private.description")}
                </p>
              </div>
              <UserProfileAchievementsSection isSelf={effectiveIsSelf} profileId={profile.id} />
            </div>
          )
        ) : null}
      </div>
    </div>
  );
}
