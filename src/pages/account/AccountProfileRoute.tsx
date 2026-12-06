// TODO(legacy-account-cleanup): File giao diện Account cũ, không còn dùng — xóa hẳn ở Lượt B.
export {};
/*
import { useState, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { UserCircle } from "lucide-react";
import type { Profile } from "@/types/database";
import { useAuth } from "@/stores/authStore";
import { updateProfileForUser } from "@/lib/profile";
import { RouteSkeleton } from "@/components/loading/RouteSkeleton";
import ConnectOCIDCard from "@/pages/account/ConnectOCIDCard";
import { ChangePasswordCard } from "./ChangePasswordCard";
import { ProfileSection } from "./ProfileSection";
import { ConnectedAccountsCard } from "./ConnectedAccountsCard";
import { queryClient } from "@/lib/queryClient";

function useProfileForm(profile: Profile | null) {
  const [fullName, setFullName] = useState(profile?.full_name ?? "");
  const [phone, setPhone] = useState(profile?.phone ?? "");
  const [username, setUsername] = useState(profile?.username ?? "");
  const [bio, setBio] = useState(profile?.bio ?? "");
  const [website, setWebsite] = useState(profile?.website ?? "");
  const [profilePublic, setProfilePublic] = useState(profile?.profile_public ?? true);

  return {
    fullName,
    phone,
    username,
    bio,
    website,
    profilePublic,
    setFullName,
    setPhone,
    setUsername,
    setBio,
    setWebsite,
    setProfilePublic,
  };
}

export function AccountProfileRoute() {
  const { t } = useTranslation("account");
  const { user, profile, profileLoading, authInitialized, refreshProfile } = useAuth();
  const [saving, setSaving] = useState(false);
  const [visibilitySaving, setVisibilitySaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const needsProfileSetup = Boolean(
    user && profile && (!profile.full_name || !profile.phone),
  );

  const {
    fullName,
    phone,
    username,
    bio,
    website,
    profilePublic,
    setFullName,
    setPhone,
    setUsername,
    setBio,
    setWebsite,
    setProfilePublic,
  } = useProfileForm(profile);

  // A cached partial profile and its complete response have the same ID.
  // Refresh untouched fields while preserving edits made during the fetch.
  const lastSyncedProfile = useRef(profile);
  useEffect(() => {
    if (!profile) return;
    const previous = lastSyncedProfile.current;
    const sameUser = previous?.id === profile.id;
    setFullName(current => !sameUser || current === (previous?.full_name ?? "") ? profile.full_name ?? "" : current);
    setPhone(current => !sameUser || current === (previous?.phone ?? "") ? profile.phone ?? "" : current);
    setUsername(current => !sameUser || current === (previous?.username ?? "") ? profile.username ?? "" : current);
    setBio(current => !sameUser || current === (previous?.bio ?? "") ? profile.bio ?? "" : current);
    setWebsite(current => !sameUser || current === (previous?.website ?? "") ? profile.website ?? "" : current);
    setProfilePublic(current => !sameUser || current === (previous?.profile_public ?? true) ? profile.profile_public ?? true : current);
    lastSyncedProfile.current = profile;
  }, [profile, setFullName, setPhone, setUsername, setBio, setWebsite, setProfilePublic]);

  async function onProfileVisibilityChange(nextProfilePublic: boolean) {
    if (!user || visibilitySaving) return;

    const previousProfilePublic = profilePublic;
    setError(null);
    setSuccess(null);
    setProfilePublic(nextProfilePublic);
    setVisibilitySaving(true);

    try {
      const updated = await updateProfileForUser(user, {
        profile_public: nextProfilePublic,
      });
      setProfilePublic(updated.profile_public ?? nextProfilePublic);
      await refreshProfile(user);
      void queryClient.invalidateQueries({ queryKey: ["xp"] });
      setSuccess(t("profile.success.visibilityUpdated"));
    } catch (err) {
      setProfilePublic(previousProfilePublic);
      setError(
        err instanceof Error && err.message
          ? err.message
          : t("profile.errors.visibilityUpdateFailed"),
      );
    } finally {
      setVisibilitySaving(false);
    }
  }

  async function onSubmitProfile(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSuccess(null);
    setSaving(true);

    try {
      if (!user) return;

      const newUsername = username.trim() || null;
      // Chỉ gửi username khi thực sự thay đổi (tránh unique constraint tự conflict)
      const usernameChanged =
        newUsername?.toLowerCase() !== (profile?.username ?? "").toLowerCase();

      const savedProfile = await updateProfileForUser(user, {
        ...(usernameChanged ? { username: newUsername } : {}),
        full_name: fullName.trim() || null,
        phone: phone.trim() || null,
        bio: bio.trim() || null,
        website: website.trim() || null,
        profile_public: profilePublic,
      });
      setFullName(current => current === fullName ? savedProfile.full_name ?? "" : current);
      await refreshProfile(user);
      void queryClient.invalidateQueries({ queryKey: ["xp"] });
      setSuccess(t("profile.success.updated"));
    } catch (err) {
      const raw = err instanceof Error ? err.message : "";
      // Unique constraint trên username (profiles_username_lower_key)
      const isUsernameTaken =
        raw.includes("profiles_username_lower_key") ||
        raw.includes("duplicate key") ||
        raw.includes("23505");
      setError(
        isUsernameTaken
          ? t("profile.errors.usernameTaken")
          : raw.includes("profile_name_")
            ? t("profile.errors.invalidName")
            : raw.includes("profile_text_invalid") || raw.includes("profile_username_too_long")
              ? t("profile.errors.invalidText")
              : raw || t("profile.errors.updateFailed"),
      );
    } finally {
      setSaving(false);
    }
  }

  // Same placeholder as the route fallback (AccountFormFallback), so it never swaps skeletons.
  if (!authInitialized || (profileLoading && !profile)) {
    return <RouteSkeleton variant="form" bare />;
  }

  if (!user) {

    return (
      <div className="flex flex-col items-center gap-3 py-16 text-center">
        <div className="flex size-12 items-center justify-center rounded-full bg-surface-raised">
          <UserCircle className="size-6 text-foreground-subtle" aria-hidden />
        </div>
        <div>
          <p className="text-sm font-medium text-foreground">
            {t("profile.mustLogin")}
          </p>
          <p className="mt-0.5 text-xs text-foreground-muted">
            {t("header.subtitle")}
          </p>
        </div>
      </div>
    );
  }

  if (!profile) {
    return (
      <div className="flex flex-col items-center gap-3 py-16 text-center">
        <p className="text-sm text-foreground-muted">
          {t("profile.errors.loadFailed")}
        </p>
        <button
          type="button"
          onClick={() => void refreshProfile(user).catch(() => undefined)}
          className="rounded-2xl border border-border-subtle bg-surface-base shadow-card px-4 py-2 text-sm transition-colors duration-150 hover:bg-surface-raised"
        >
          {t("profile.retry")}
        </button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      {needsProfileSetup ? (
        <div className="rounded-md border border-warning/20 bg-warning/10 p-4 text-sm text-warning">
          <p className="font-medium">{t("profile.setupWarning.title")}</p>
          <p className="mt-2 leading-relaxed">{t("profile.setupWarning.body")}</p>
        </div>
      ) : null}

      <ProfileSection
        key={profile.updated_at || profile.id}
        sessionEmail={user.email ?? user.id}
        username={username}
        fullName={fullName}
        phone={phone}
        avatarUrl={profile.avatar_url ?? ""}
        avatarSeed={profile.avatar_seed ?? null}
        avatarConfig={profile.avatar_config}
        userId={user?.id ?? null}
        bio={bio}
        website={website}
        profilePublic={profilePublic}
        profileLinkHandle={username.trim() || profile.ocid?.trim() || profile.id}
        setFullName={setFullName}
        setPhone={setPhone}
        saving={saving}
        setUsername={setUsername}
        setBio={setBio}
        setWebsite={setWebsite}
        onProfileVisibilityChange={onProfileVisibilityChange}
        visibilitySaving={visibilitySaving}
        error={error}
        success={success}
        onSubmit={onSubmitProfile}
      />

      // Khối XP Activity đã chuyển sang tab Activity trên hồ sơ công khai
      <ConnectedAccountsCard />
      <ConnectOCIDCard />
      <ChangePasswordCard user={user} />
    </div>
  );
}
*/
