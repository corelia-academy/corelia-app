import { useState } from "react";
import { useTranslation } from "react-i18next";
// TODO(legacy-account-cleanup): Xóa ở Lượt B
// import { Navigate } from "react-router";
import { GithubLogo } from "@phosphor-icons/react";
import {
  Building2,
  FilePenLine,
  GraduationCap,
  Link2,
  Plus,
  ShieldCheck,
  Trash2,
  Globe,
  Linkedin,
  Twitter,
  Youtube,
  Facebook,
  Instagram,
} from "lucide-react";
import { useAuth } from "@/stores/authStore";
// TODO(legacy-account-cleanup): Xóa ở Lượt B
// import { RouteSkeleton } from "@/components/loading/RouteSkeleton";
import { updateProfileForUser } from "@/lib/profile";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { InstructorSocialLink, InstructorSocialPlatform } from "@/types/database";

const SOCIAL_PLATFORMS: { value: InstructorSocialPlatform; label: string }[] = [
  { value: "linkedin", label: "LinkedIn" },
  { value: "github", label: "GitHub" },
  { value: "twitter", label: "Twitter / X" },
  { value: "youtube", label: "YouTube" },
  { value: "facebook", label: "Facebook" },
  { value: "instagram", label: "Instagram" },
  { value: "tiktok", label: "TikTok" },
  { value: "website", label: "Website" },
  { value: "other", label: "Khác" },
];

function SocialPlatformIcon({ platform }: { platform: InstructorSocialPlatform }) {
  const cls = "size-4 shrink-0";
  switch (platform) {
    case "github": return <GithubLogo className={cls} weight="duotone" aria-hidden />;
    case "linkedin": return <Linkedin className={cls} aria-hidden />;
    case "twitter": return <Twitter className={cls} aria-hidden />;
    case "youtube": return <Youtube className={cls} aria-hidden />;
    case "facebook": return <Facebook className={cls} aria-hidden />;
    case "instagram": return <Instagram className={cls} aria-hidden />;
    default: return <Globe className={cls} aria-hidden />;
  }
}

function InstructorProfileSection() {
  const { t } = useTranslation("account");
  const { user, profile, refreshProfile } = useAuth();
  const [headline, setHeadline] = useState(profile?.instructor_headline ?? "");
  const [bio, setBio] = useState(
    profile?.instructor_bio?.trim() ? profile.instructor_bio : (profile?.bio ?? ""),
  );
  const [organization, setOrganization] = useState(
    profile?.instructor_organization ?? "",
  );
  const [website, setWebsite] = useState(
    profile?.instructor_website?.trim() ? profile.instructor_website : (profile?.website ?? ""),
  );
  // Giá trị đang lưu, dùng để biết người dùng có thật sự sửa bio/website không
  const [saved, setSaved] = useState({ bio, website });
  const [socialLinks, setSocialLinks] = useState<InstructorSocialLink[]>(
    profile?.instructor_social_links ?? [],
  );
  const [newPlatform, setNewPlatform] = useState<InstructorSocialPlatform>("linkedin");
  const [newUrl, setNewUrl] = useState("");
  const [newLabel, setNewLabel] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  if (!profile || profile.role !== "instructor") {
    return (
      <div className="flex flex-col items-center gap-3 py-16 text-center">
        <div className="flex size-12 items-center justify-center rounded-full bg-surface-raised">
          <GraduationCap className="size-6 text-foreground-subtle" aria-hidden />
        </div>
        <div>
          <p className="text-sm font-medium text-foreground">
            {t("instructorProfile.onlyInstructors")}
          </p>
          <p className="mt-0.5 text-xs text-foreground-muted">
            {t("nav.instructor.description")}
          </p>
        </div>
      </div>
    );
  }

  function handleAddLink() {
    setAddError(null);
    const url = newUrl.trim();
    if (!url) {
      setAddError(t("instructorProfile.socialLinks.errors.urlRequired"));
      return;
    }
    if (!/^https?:\/\/.+/.test(url)) {
      setAddError(t("instructorProfile.socialLinks.errors.urlInvalid"));
      return;
    }
    setSocialLinks((prev) => [
      ...prev,
      { platform: newPlatform, url, label: newLabel.trim() || null },
    ]);
    setNewUrl("");
    setNewLabel("");
  }

  function handleRemoveLink(idx: number) {
    setSocialLinks((prev) => prev.filter((_, i) => i !== idx));
  }

  async function onSubmitInstructorProfile(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSuccess(null);
    setSaving(true);
    try {
      if (!user) return;
      const trimmedBio = bio.trim() || null;
      const trimmedWebsite = website.trim() || null;
      const saveBio = bio.trim() !== saved.bio.trim();
      const saveWebsite = website.trim() !== saved.website.trim();
      await updateProfileForUser(user, {
        ...(saveBio ? { bio: trimmedBio, instructor_bio: trimmedBio } : {}),
        ...(saveWebsite ? { website: trimmedWebsite, instructor_website: trimmedWebsite } : {}),
        instructor_headline: headline.trim() || null,
        instructor_organization: organization.trim() || null,
        instructor_social_links: socialLinks.length > 0 ? socialLinks : null,
      });
      setSaved({ bio, website });
      await refreshProfile(user);
      setSuccess(t("instructorProfile.success.updated"));
    } catch (err) {
      const message =
        err instanceof Error ? err.message : t("instructorProfile.errors.updateFailed");
      setError(message);
    } finally {
      setSaving(false);
    }
  }

  const originLabel =
    profile.instructor_origin === "corelia"
      ? t("instructorProfile.origin.corelia")
      : profile.instructor_origin === "external"
        ? t("instructorProfile.origin.external")
        : t("instructorProfile.origin.unknown");
  const completedFields = [
    headline.trim(),
    bio.trim(),
    organization.trim(),
    website.trim(),
    socialLinks.length > 0 ? "1" : "",
  ].filter(Boolean).length;
  const completionPercent = Math.round((completedFields / 5) * 100);

  return (
    <form
      onSubmit={(e) => void onSubmitInstructorProfile(e)}
      className="space-y-5 rounded-2xl border border-border-subtle bg-surface-base shadow-card p-4 sm:p-5"
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h2 className="text-heading-medium font-display text-foreground">
              {t("instructorProfile.title")}
            </h2>
            <p className="mt-1 text-sm text-foreground-muted">
              {t("instructorProfile.subtitle")}
            </p>
          </div>
          <div className="inline-flex items-center rounded-full border border-border-subtle bg-surface-raised px-3 py-2 text-xs font-medium text-foreground">
            <ShieldCheck className="mr-2 size-4 shrink-0 text-primary" aria-hidden />
            {t("instructorProfile.completion", { percent: completionPercent })}
          </div>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <div className="rounded-2xl border border-border-subtle bg-surface-base shadow-card p-4">
            <p className="text-xs font-semibold uppercase tracking-widest text-foreground-muted">
              {t("instructorProfile.cards.originLabel")}
            </p>
            <p className="mt-2 text-sm font-medium text-foreground">
              {originLabel}
            </p>
          </div>
          <div className="rounded-2xl border border-border-subtle bg-surface-base shadow-card p-4">
            <p className="text-xs font-semibold uppercase tracking-widest text-foreground-muted">
              {t("instructorProfile.cards.organizationLabel")}
            </p>
            <p className="mt-2 text-sm font-medium text-foreground">
              {organization.trim() || t("instructorProfile.common.notUpdated")}
            </p>
          </div>
          <div className="rounded-2xl border border-border-subtle bg-surface-base shadow-card p-4">
            <p className="text-xs font-semibold uppercase tracking-widest text-foreground-muted">
              {t("instructorProfile.cards.headlineLabel")}
            </p>
            <p className="mt-2 text-sm font-medium text-foreground">
              {headline.trim() || t("instructorProfile.common.notUpdated")}
            </p>
          </div>
          <div className="rounded-2xl border border-border-subtle bg-surface-base shadow-card p-4">
            <p className="text-xs font-semibold uppercase tracking-widest text-foreground-muted">
              {t("instructorProfile.cards.websiteLabel")}
            </p>
            <p className="mt-2 text-sm font-medium text-foreground">
              {website.trim() || t("instructorProfile.common.notUpdated")}
            </p>
          </div>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <div className="rounded-md border border-border-subtle bg-surface-raised p-4">
          <div className="mb-2 flex items-center gap-2 text-sm font-medium text-foreground">
            <Building2 className="size-4 shrink-0 text-primary" aria-hidden />
            {t("instructorProfile.tips.organization.title")}
          </div>
          <p className="text-sm text-foreground-muted">
            {t("instructorProfile.tips.organization.body")}
          </p>
        </div>
        <div className="rounded-md border border-border-subtle bg-surface-raised p-4">
          <div className="mb-2 flex items-center gap-2 text-sm font-medium text-foreground">
            <FilePenLine className="size-4 shrink-0 text-primary" aria-hidden />
            {t("instructorProfile.tips.intro.title")}
          </div>
          <p className="text-sm text-foreground-muted">
            {t("instructorProfile.tips.intro.body")}
          </p>
        </div>
        <div className="rounded-md border border-border-subtle bg-surface-raised p-4">
          <div className="mb-2 flex items-center gap-2 text-sm font-medium text-foreground">
            <Link2 className="size-4 shrink-0 text-primary" aria-hidden />
            {t("instructorProfile.tips.externalProfile.title")}
          </div>
          <p className="text-sm text-foreground-muted">
            {t("instructorProfile.tips.externalProfile.body")}
          </p>
        </div>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <div className="space-y-1.5">
          <Label className="text-sm font-medium" htmlFor="instructor_origin">
            {t("instructorProfile.fields.origin.label")}
          </Label>
          <div className="rounded border border-border bg-surface-raised px-3 py-2 text-sm">
            {originLabel}
          </div>
          <p className="text-xs text-foreground-muted">
            {t("instructorProfile.fields.origin.hint")}
          </p>
        </div>

        <div className="space-y-1.5">
          <Label className="text-sm font-medium" htmlFor="instructor_org">
            {t("instructorProfile.fields.organization.label")}
          </Label>
          <Input
            id="instructor_org"
            value={organization}
            onChange={(e) => setOrganization(e.target.value)}
            placeholder={t("instructorProfile.fields.organization.placeholder")}
          />
        </div>
      </div>

      <div className="space-y-1.5">
        <Label className="text-sm font-medium" htmlFor="instructor_headline">
          {t("instructorProfile.fields.headline.label")}
        </Label>
        <Input
          id="instructor_headline"
          value={headline}
          onChange={(e) => setHeadline(e.target.value)}
          placeholder={t("instructorProfile.fields.headline.placeholder")}
        />
      </div>

      <div className="space-y-1.5">
        <Label className="text-sm font-medium" htmlFor="instructor_bio">
          {t("instructorProfile.fields.bio.label")}
        </Label>
        <textarea
          id="instructor_bio"
          value={bio}
          onChange={(e) => setBio(e.target.value)}
          rows={5}
          className="min-h-32 w-full rounded border border-border bg-surface-base px-3 py-2 text-sm outline-none transition-colors duration-150 focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/15"
          placeholder={t("instructorProfile.fields.bio.placeholder")}
        />
      </div>

      <div className="space-y-1.5">
        <Label className="text-sm font-medium" htmlFor="instructor_website">
          {t("instructorProfile.fields.website.label")}
        </Label>
        <Input
          id="instructor_website"
          value={website}
          onChange={(e) => setWebsite(e.target.value)}
          placeholder={t("instructorProfile.fields.website.placeholder")}
        />
      </div>

      {/* Social links */}
      <div className="space-y-3">
        <div>
          <p className="text-sm font-medium text-foreground">
            {t("instructorProfile.socialLinks.title")}
          </p>
          <p className="mt-0.5 text-xs text-foreground-muted">
            {t("instructorProfile.socialLinks.subtitle")}
          </p>
        </div>

        {/* Existing links */}
        {socialLinks.length > 0 ? (
          <ul className="space-y-2">
            {socialLinks.map((link, idx) => {
              const platformMeta = SOCIAL_PLATFORMS.find((p) => p.value === link.platform);
              const displayLabel = link.label?.trim() || platformMeta?.label || link.platform;
              return (
                <li
                  key={idx}
                  className="flex items-center gap-3 rounded-lg border border-border-subtle bg-surface-raised px-3 py-2 text-sm"
                >
                  <SocialPlatformIcon platform={link.platform} />
                  <span className="min-w-0 flex-1">
                    <span className="font-medium text-foreground">{displayLabel}</span>
                    <span className="ml-2 truncate text-foreground-muted">{link.url}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => handleRemoveLink(idx)}
                    className="ml-auto shrink-0 rounded p-1 text-foreground-muted transition-colors hover:bg-destructive/10 hover:text-destructive"
                    aria-label={t("instructorProfile.socialLinks.removeLabel")}
                  >
                    <Trash2 className="size-3.5" aria-hidden />
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-xs text-foreground-muted italic">
            {t("instructorProfile.socialLinks.empty")}
          </p>
        )}

        {/* Add link row */}
        <div className="rounded-lg border border-border-subtle bg-surface-base p-3 space-y-2">
          <p className="text-xs font-medium text-foreground-muted uppercase tracking-wide">
            {t("instructorProfile.socialLinks.addTitle")}
          </p>
          <div className="grid gap-2 sm:grid-cols-[160px_1fr_1fr_auto]">
            <select
              value={newPlatform}
              onChange={(e) => setNewPlatform(e.target.value as InstructorSocialPlatform)}
              className="rounded border border-border bg-surface-base px-3 py-2 text-sm text-foreground outline-none transition-colors focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/15"
            >
              {SOCIAL_PLATFORMS.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.label}
                </option>
              ))}
            </select>
            <Input
              value={newUrl}
              onChange={(e) => setNewUrl(e.target.value)}
              placeholder={t("instructorProfile.socialLinks.urlPlaceholder")}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); handleAddLink(); }}}
            />
            <Input
              value={newLabel}
              onChange={(e) => setNewLabel(e.target.value)}
              placeholder={t("instructorProfile.socialLinks.labelPlaceholder")}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); handleAddLink(); }}}
            />
            <Button type="button" variant="cta" hierarchy="secondary" size="small" onClick={handleAddLink}>
              <Plus className="size-4" aria-hidden />
              <span className="sr-only">{t("instructorProfile.socialLinks.addButton")}</span>
            </Button>
          </div>
          {addError ? (
            <p className="text-xs text-destructive">{addError}</p>
          ) : null}
        </div>
      </div>

      {error ? (
        <div className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
          {error}
        </div>
      ) : null}

      {success ? (
        <div className="rounded-md border border-success/20 bg-success/10 p-3 text-sm text-success">
          {success}
        </div>
      ) : null}

      <div className="flex justify-end">
        <Button type="submit" disabled={saving}>
          {saving ? t("instructorProfile.actions.saving") : t("instructorProfile.actions.save")}
        </Button>
      </div>
    </form>
  );
}

// TODO(legacy-account-cleanup): Xóa hẳn ở Lượt B (chỉ giữ InstructorWorkspaceProfileRoute cho /instructor/profile)
// export function AccountInstructorProfileRoute() {
//   const { profile, profileLoading } = useAuth();
//   // Hard reload: wait for the profile before deciding, or instructors get bounced to /account.
//   if (profileLoading) {
//     return <RouteSkeleton variant="form" bare />;
//   }
//   if (profile?.role !== "instructor") {
//     return <Navigate to="/account" replace />;
//   }
//   return <InstructorProfileSection key={profile.id} />;
// }

export function InstructorWorkspaceProfileRoute() {
  return (
    <div className="container-app py-6 sm:py-8">
      <InstructorProfileSection />
    </div>
  );
}

