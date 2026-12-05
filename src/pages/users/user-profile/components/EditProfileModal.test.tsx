// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditProfileModal } from "./EditProfileModal";
import { updateProfileForUser } from "@/lib/profile";
import { queryClient } from "@/lib/queryClient";
import { toast } from "sonner";

const refreshProfile = vi.fn(async () => undefined);

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/UserAvatar", () => ({ UserAvatar: () => <span data-testid="avatar" /> }));
const defaultProfile = () => ({
  id: "11111111-1111-4111-8111-111111111111",
  full_name: "Admin Local",
  username: "admin_local",
  role: "student",
  bio: null as string | null,
  website: null as string | null,
  instructor_bio: null as string | null,
  instructor_website: null as string | null,
  instructor_headline: null as string | null,
  instructor_organization: null as string | null,
  instructor_origin: null as string | null,
  instructor_social_links: null as Array<{ platform: string; url: string; label?: string | null }> | null,
  avatar_url: null,
  avatar_seed: null,
  avatar_config: { selections: {}, colors: {} },
});

const authState = {
  user: { id: "11111111-1111-4111-8111-111111111111" },
  profile: defaultProfile(),
  refreshProfile: (...args: unknown[]) => refreshProfile(...(args as [])),
};

vi.mock("@/stores/authStore", () => ({ useAuth: () => authState }));
vi.mock("@/lib/profile", () => ({ updateProfileForUser: vi.fn() }));
vi.mock("@/features/profiles/publicProfileQueries", () => ({ publicProfileKeys: { all: ["public-profiles"] } }));
vi.mock("@/lib/queryClient", () => ({ queryClient: { invalidateQueries: vi.fn(async () => undefined) } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let cleanup: (() => void) | undefined;
const onOpenChange = vi.fn();
const onEditAvatar = vi.fn();

beforeEach(() => {
  authState.profile = defaultProfile();
  vi.mocked(updateProfileForUser).mockResolvedValue({} as never);
});
afterEach(() => {
  cleanup?.();
  vi.clearAllMocks();
});

async function renderModal() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  cleanup = () => { act(() => root.unmount()); container.remove(); };
  await act(async () => {
    root.render(<EditProfileModal open onOpenChange={onOpenChange} onEditAvatar={onEditAvatar} />);
  });
}

const modal = (type: "slot" | "confirmation") => document.querySelector<HTMLElement>(`[data-slot="modal"][data-type="${type}"]`)!;
const confirmButton = (type: "slot" | "confirmation") =>
  [...modal(type).querySelectorAll<HTMLButtonElement>('[data-slot="modal-actions"] button')].find((button) => button.textContent === "userProfile.edit.confirm")!;

describe("edit profile modal", () => {
  it("asks for confirmation and saves only the public profile fields", async () => {
    await renderModal();
    await act(async () => confirmButton("slot").click());
    expect(updateProfileForUser).not.toHaveBeenCalled();
    expect(modal("confirmation")).not.toBeNull();

    await act(async () => confirmButton("confirmation").click());
    expect(updateProfileForUser).toHaveBeenCalledWith(
      expect.objectContaining({ id: "11111111-1111-4111-8111-111111111111" }),
      { full_name: "Admin Local", bio: null, website: null },
    );
    expect(refreshProfile).toHaveBeenCalled();
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["public-profiles"] });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(toast.success).toHaveBeenCalledWith("profile.success.updated");
  });

  it("has no username field: the username is changed in Settings", async () => {
    await renderModal();
    const values = [...modal("slot").querySelectorAll<HTMLInputElement>("input")].map((input) => input.value);
    expect(values).not.toContain("admin_local");
    expect(modal("slot").textContent).not.toContain("profile.username.label");
  });

  it("shows the old save error and keeps the form open", async () => {
    vi.mocked(updateProfileForUser).mockRejectedValue(new Error("profile_name_too_long"));
    await renderModal();
    await act(async () => confirmButton("slot").click());
    await act(async () => confirmButton("confirmation").click());
    expect(modal("slot").querySelector('[role="alert"]')?.textContent).toBe("profile.errors.invalidName");
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("opens the avatar editor from the avatar row", async () => {
    await renderModal();
    const button = [...modal("slot").querySelectorAll("button")].find((item) => item.textContent === "avatarEditor.edit")!;
    act(() => button.click());
    expect(onEditAvatar).toHaveBeenCalled();
  });

  const setValue = (input: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const linkField = (label: string) => modal("slot").querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;

  it("saves a GitHub link into the social links list", async () => {
    await renderModal();
    await setValue(linkField("userProfile.edit.linkGithub"), "https://github.com/corelia");
    await act(async () => confirmButton("slot").click());
    await act(async () => confirmButton("confirmation").click());
    expect(updateProfileForUser).toHaveBeenCalledWith(expect.anything(),
      expect.objectContaining({ instructor_social_links: [{ platform: "github", url: "https://github.com/corelia" }] }));
  });

  it("blocks a link that is not http or https", async () => {
    await renderModal();
    await setValue(linkField("userProfile.edit.linkLinkedin"), "javascript:alert(1)");
    await act(async () => confirmButton("slot").click());
    expect(modal("confirmation")).toBeNull();
    expect(modal("slot").querySelector('[role="alert"]')?.textContent).toBe("instructorProfile.socialLinks.errors.urlInvalid");
    expect(updateProfileForUser).not.toHaveBeenCalled();
  });

  it("shows the website field first, then adds more link fields", async () => {
    await renderModal();
    const count = () => modal("slot").querySelectorAll('input[type="url"]').length;
    const add = () => act(async () => [...modal("slot").querySelectorAll("button")].find((b) => b.textContent === "userProfile.edit.addLink")!.click());
    expect(count()).toBe(2);
    await add();
    expect(count()).toBe(3);
    await add();
    expect(count()).toBe(4);
  });

  it("blocks a website that is not http or https", async () => {
    await renderModal();
    await act(async () => [...modal("slot").querySelectorAll("button")].find((b) => b.textContent === "userProfile.edit.addLink")!.click());
    await setValue(linkField("profile.website.label"), "abc.com");
    await act(async () => confirmButton("slot").click());
    expect(modal("confirmation")).toBeNull();
    expect(updateProfileForUser).not.toHaveBeenCalled();
  });

  it("highlights duplicate links in real time with aria-describedby without blocking save", async () => {
    await renderModal();
    await act(async () => [...modal("slot").querySelectorAll("button")].find((b) => b.textContent === "userProfile.edit.addLink")!.click());
    await setValue(linkField("userProfile.edit.linkGithub"), "https://github.com/corelia");
    await setValue(linkField("profile.website.label"), "https://github.com/corelia");

    const badgeEls = [...modal("slot").querySelectorAll('[data-slot="badge"]')];
    expect(badgeEls.map((el) => el.textContent)).toEqual(["#1", "userProfile.edit.duplicateLink"]);
    expect(badgeEls[1].className).toContain("bg-warning-soft");
    expect(badgeEls[1].querySelector("svg")).not.toBeNull();
    expect(badgeEls[1].id).toBe("profile-duplicate-link-website");
    expect(linkField("profile.website.label").getAttribute("aria-describedby")).toContain("profile-duplicate-link-website");
    expect(linkField("userProfile.edit.linkGithub").getAttribute("aria-describedby")).toBeNull();
    expect(modal("slot").querySelector(".border-warning\\/70")).toBeNull();

    await act(async () => confirmButton("slot").click());
    expect(modal("confirmation")).not.toBeNull();
    await act(async () => confirmButton("confirmation").click());
    expect(updateProfileForUser).toHaveBeenCalled();
  });

  it("clears duplicate badges immediately when links become unique", async () => {
    await renderModal();
    await setValue(linkField("userProfile.edit.linkGithub"), "https://github.com/corelia");
    await setValue(linkField("userProfile.edit.linkLinkedin"), "https://github.com/corelia");
    expect(modal("slot").querySelectorAll('[data-slot="badge"]')).toHaveLength(2);

    await setValue(linkField("userProfile.edit.linkLinkedin"), "https://linkedin.com/in/corelia");
    expect(modal("slot").querySelectorAll('[data-slot="badge"]')).toHaveLength(0);
    expect(linkField("userProfile.edit.linkLinkedin").getAttribute("aria-describedby")).toBeNull();
  });

  it("flags duplicate links when URLs differ only by scheme/host case, default port, or trailing slash", async () => {
    await renderModal();
    await setValue(linkField("userProfile.edit.linkGithub"), "https://github.com/corelia");
    await setValue(linkField("userProfile.edit.linkLinkedin"), "HTTPS://GITHUB.com:443/corelia/");

    const badges = [...modal("slot").querySelectorAll('[data-slot="badge"]')];
    expect(badges.map((el) => el.textContent)).toEqual(["#1", "userProfile.edit.duplicateLink"]);
    expect(linkField("userProfile.edit.linkGithub").getAttribute("aria-describedby")).toBeNull();
    expect(linkField("userProfile.edit.linkLinkedin").getAttribute("aria-describedby")).toBe("profile-duplicate-link-link-1");
  });

  it("prioritizes instructor_bio and instructor_website for instructors and syncs both pairs on save", async () => {
    authState.profile = {
      ...defaultProfile(),
      role: "instructor",
      bio: "Old student bio",
      website: "https://old.example.com",
      instructor_bio: "Updated **instructor** bio",
      instructor_website: "https://instructor.example.com",
      instructor_headline: "Lead Mentor",
      instructor_organization: "Corelia",
    };

    await renderModal();
    const bioTextarea = modal("slot").querySelector<HTMLTextAreaElement>("textarea")!;
    expect(bioTextarea.value).toBe("Updated **instructor** bio");
    expect(linkField("profile.website.label").value).toBe("https://instructor.example.com");

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(bioTextarea, "New bio");
      bioTextarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await setValue(linkField("profile.website.label"), "https://new.example.com");
    await act(async () => confirmButton("slot").click());
    await act(async () => confirmButton("confirmation").click());
    expect(updateProfileForUser).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        bio: "New bio",
        instructor_bio: "New bio",
        website: "https://new.example.com",
        instructor_website: "https://new.example.com",
      }),
    );
  });

  it("does not overwrite the general bio and website when an instructor saves without editing them", async () => {
    authState.profile = {
      ...defaultProfile(),
      role: "instructor",
      bio: "General bio",
      website: "https://general.example.com",
      instructor_bio: "Teaching bio edited by admin",
      instructor_website: "https://teaching.example.com",
    };

    await renderModal();
    await act(async () => confirmButton("slot").click());
    await act(async () => confirmButton("confirmation").click());

    const payload = vi.mocked(updateProfileForUser).mock.calls[0][1];
    expect(payload).not.toHaveProperty("bio");
    expect(payload).not.toHaveProperty("instructor_bio");
    expect(payload).not.toHaveProperty("website");
    expect(payload).not.toHaveProperty("instructor_website");
  });

  it("falls back to general bio and website when instructor fields are blank strings", async () => {
    authState.profile = {
      ...defaultProfile(),
      role: "instructor",
      bio: "Fallback bio",
      website: "https://fallback.example.com",
      instructor_bio: "   ",
      instructor_website: "",
    };

    await renderModal();
    expect(modal("slot").querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("Fallback bio");
    expect(linkField("profile.website.label").value).toBe("https://fallback.example.com");
  });
});
