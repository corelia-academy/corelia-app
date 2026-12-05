// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InstructorWorkspaceProfileRoute } from "./AccountInstructorRoutes";
import { updateProfileForUser } from "@/lib/profile";

const refreshProfile = vi.fn(async () => undefined);

const defaultProfile = () => ({
  id: "11111111-1111-4111-8111-111111111111",
  role: "instructor" as "instructor" | "student",
  bio: null as string | null,
  website: null as string | null,
  instructor_bio: null as string | null,
  instructor_website: null as string | null,
  instructor_headline: null as string | null,
  instructor_organization: null as string | null,
  instructor_origin: "corelia" as "corelia" | "external" | null,
  instructor_social_links: null,
});

const authState = vi.hoisted(() => ({
  user: { id: "11111111-1111-4111-8111-111111111111" },
  profile: null as ReturnType<typeof defaultProfile> | null,
  refreshProfile: (...args: unknown[]) => refreshProfile(...(args as [])),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/stores/authStore", () => ({ useAuth: () => authState }));
vi.mock("@/lib/profile", () => ({ updateProfileForUser: vi.fn() }));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let cleanup: (() => void) | undefined;

beforeEach(() => {
  authState.profile = defaultProfile();
  vi.mocked(updateProfileForUser).mockResolvedValue({} as never);
});

afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  vi.clearAllMocks();
});

async function mount() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  cleanup = () => {
    act(() => root.unmount());
    container.remove();
  };
  await act(async () => {
    root.render(<InstructorWorkspaceProfileRoute />);
  });
  return container;
}

const setTextarea = (el: HTMLTextAreaElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });

const setInput = (el: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });

describe("InstructorWorkspaceProfileRoute", () => {
  it("prioritizes instructor_bio and instructor_website and falls back to bio/website when blank", async () => {
    authState.profile = {
      ...defaultProfile(),
      bio: "Fallback bio",
      website: "https://fallback.example.com",
      instructor_bio: "   ",
      instructor_website: "",
    };

    const container = await mount();
    expect(container.querySelector<HTMLTextAreaElement>("#instructor_bio")!.value).toBe("Fallback bio");
    expect(container.querySelector<HTMLInputElement>("#instructor_website")!.value).toBe("https://fallback.example.com");

    cleanup?.();
    authState.profile = {
      ...defaultProfile(),
      bio: "Old bio",
      website: "https://old.example.com",
      instructor_bio: "Primary **instructor** bio",
      instructor_website: "https://instructor.example.com",
    };

    const container2 = await mount();
    expect(container2.querySelector<HTMLTextAreaElement>("#instructor_bio")!.value).toBe("Primary **instructor** bio");
    expect(container2.querySelector<HTMLInputElement>("#instructor_website")!.value).toBe("https://instructor.example.com");
  });

  it("syncs both bio/website and instructor_bio/instructor_website on submit and trims blanks to null", async () => {
    authState.profile = {
      ...defaultProfile(),
      instructor_headline: "Lead Mentor",
      instructor_organization: "Corelia",
    };

    const container = await mount();
    await setTextarea(container.querySelector<HTMLTextAreaElement>("#instructor_bio")!, "  Updated **bio**  ");
    await setInput(container.querySelector<HTMLInputElement>("#instructor_website")!, "  https://corelia.dev  ");

    const form = container.querySelector<HTMLFormElement>("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(updateProfileForUser).toHaveBeenCalledWith(
      expect.objectContaining({ id: "11111111-1111-4111-8111-111111111111" }),
      expect.objectContaining({
        bio: "Updated **bio**",
        instructor_bio: "Updated **bio**",
        website: "https://corelia.dev",
        instructor_website: "https://corelia.dev",
        instructor_headline: "Lead Mentor",
        instructor_organization: "Corelia",
      }),
    );
    expect(refreshProfile).toHaveBeenCalled();

    await setTextarea(container.querySelector<HTMLTextAreaElement>("#instructor_bio")!, "   ");
    await setInput(container.querySelector<HTMLInputElement>("#instructor_website")!, "   ");
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(updateProfileForUser).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        bio: null,
        instructor_bio: null,
        website: null,
        instructor_website: null,
      }),
    );
  });

  it("keeps the general bio and website when they were not edited", async () => {
    authState.profile = {
      ...defaultProfile(),
      bio: "General bio",
      instructor_bio: "Teaching bio edited by admin",
    };

    const container = await mount();
    await act(async () => {
      container.querySelector<HTMLFormElement>("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    const payload = vi.mocked(updateProfileForUser).mock.calls[0][1];
    expect(payload).not.toHaveProperty("bio");
    expect(payload).not.toHaveProperty("instructor_bio");
    expect(payload).not.toHaveProperty("website");
  });

  it("shows the instructor-only notice and hides the form for non-instructors", async () => {
    authState.profile = { ...defaultProfile(), role: "student" };
    const container = await mount();
    expect(container.querySelector("form")).toBeNull();
    expect(container.textContent).toContain("instructorProfile.onlyInstructors");
  });
});
