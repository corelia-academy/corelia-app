// @vitest-environment happy-dom

import { QueryClientProvider } from "@tanstack/react-query";
import type { User } from "@supabase/supabase-js";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RequireAuth } from "@/components/auth/RequireAuth";
import { RequireRole } from "@/components/auth/RequireRole";
import { appUrl } from "@/lib/appUrl";
import { getProfileForUser } from "@/lib/profile";
import { queryClient } from "@/lib/queryClient";
import Auth from "@/pages/login/Auth";
import { useAuthStore } from "@/stores/authStore";

const database = vi.hoisted(() => {
  vi.stubEnv("BASE_URL", "/learn/");
  return {
    readProfile: vi.fn(),
    insertProfile: vi.fn(),
    signInWithOAuth: vi.fn(),
    signInWithPassword: vi.fn(),
    readMfaLevel: vi.fn(),
  };
});

vi.mock("@/lib/supabase", () => ({
  supabase: {
    auth: {
      signInWithOAuth: database.signInWithOAuth,
      signInWithPassword: database.signInWithPassword,
      mfa: {
        getAuthenticatorAssuranceLevel: database.readMfaLevel,
      },
    },
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: database.readProfile }) }),
      insert: database.insertProfile,
    }),
  },
}));

vi.mock("react-i18next", async (importOriginal) => ({
  ...await importOriginal<typeof import("react-i18next")>(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));

vi.mock("@/components/base/LanguageSwitcher", () => ({ LanguageSwitcher: () => null }));
vi.mock("@/lib/hcaptchaConfig", () => ({ isHcaptchaConfigured: () => false }));
vi.mock("@/pages/login/components/LoginMfaChallenge", () => ({
  LoginMfaChallenge: ({ onSuccess }: { onSuccess: () => void }) => (
    <button type="button" onClick={onSuccess}>Complete MFA</button>
  ),
}));

const user: User = { id: "user-1", app_metadata: {}, user_metadata: {}, aud: "authenticated", created_at: "" };
const lesson = "/study/course-1/lesson/lesson-3?tab=notes&view=full#example";
const profileError = { message: "Profile request timed out" };

function CurrentLocation() {
  const { pathname, search, hash } = useLocation();
  return <output aria-label="Current location">{pathname}{search}{hash}</output>;
}

describe("authentication navigation", () => {
  let container: HTMLElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.resetAllMocks();
    useAuthStore.getState().setAuthState(null, "anonymous");
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    database.readProfile.mockResolvedValue({ data: { id: user.id, role: "student", username: "learner" } });
    database.readMfaLevel.mockResolvedValue({ data: { currentLevel: "aal1", nextLevel: "aal1" } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    queryClient.clear();
    container.remove();
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  async function renderAt(url: string) {
    await act(async () => root.render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter key={url} basename="/learn" initialEntries={[url]}>
          <CurrentLocation />
          <Routes>
            <Route path="/" element={<div>Home</div>} />
            <Route path="/login" element={<Auth />} />
            <Route path="/study/:courseId/lesson/:lessonId" element={<RequireAuth><div>Lesson 3</div></RequireAuth>} />
            <Route path="/admin/hackathons" element={<RequireRole roles={["admin"]}><div>Manage hackathons</div></RequireRole>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    ));
  }

  function clickButton(label: string) {
    const button = [...container.querySelectorAll("button")].find((item) => item.textContent === label);
    expect(button).toBeDefined();
    button!.click();
  }

  function expectLocation(path: string) {
    expect(container.querySelector("output")?.textContent).toBe(path);
  }

  async function waitForChange(check: () => void) {
    await vi.waitFor(async () => {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
      check();
    });
  }

  it.each([["Google", "google"], ["GitHub", "github"]])(
    "opens the original lesson after a new browser navigation from %s",
    async (label, provider) => {
      database.signInWithOAuth.mockResolvedValue({ error: null });
      await renderAt(`/learn${lesson}`);
      expectLocation("/login");
      await act(async () => clickButton(label));

      const request = database.signInWithOAuth.mock.calls[0]?.[0];
      expect(request.provider).toBe(provider);
      const callback = new URL(request.options.redirectTo);
      expect(callback.pathname).toBe("/learn/login");
      expect(callback.searchParams.get("next")).toBe(lesson);

      await renderAt(`${callback.pathname}${callback.search}`);
      await act(async () => useAuthStore.getState().setAuthState(user, "authenticated"));
      await waitForChange(() => expectLocation(lesson));
      expect(container.textContent).toContain("Lesson 3");
    },
  );

  it("uses the app home when the login target is invalid", async () => {
    database.signInWithOAuth.mockResolvedValue({ error: null });
    await renderAt("/learn/login?next=https%3A%2F%2Fexample.com");
    await act(async () => clickButton("Google"));
    expect(database.signInWithOAuth).toHaveBeenCalledWith({
      provider: "google", options: { redirectTo: appUrl("/") },
    });
  });

  it("keeps the OAuth callback on the login page until MFA succeeds", async () => {
    database.readMfaLevel.mockResolvedValue({ data: { currentLevel: "aal1", nextLevel: "aal2" } });
    useAuthStore.getState().setAuthState(user, "authenticated");
    await renderAt(`/learn/login?${new URLSearchParams({ next: lesson })}`);
    await waitForChange(() => expect(container.textContent).toContain("Complete MFA"));
    expect(container.querySelector("output")?.textContent).toMatch(/^\/login\?/);
    expect(container.textContent).not.toContain("Lesson 3");

    await act(async () => clickButton("Complete MFA"));
    await waitForChange(() => expectLocation(lesson));
  });

  it("preserves the original lesson for a password sign-in", async () => {
    database.signInWithPassword.mockImplementationOnce(async () => {
      useAuthStore.getState().setAuthState(user, "authenticated");
      return { data: { user }, error: null };
    });
    await renderAt(`/learn${lesson}`);
    expectLocation("/login");
    await act(async () => {
      const inputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      for (const [id, value] of [["email", "learner@example.com"], ["password", "test-only-password"]]) {
        const input = container.querySelector<HTMLInputElement>(`#${id}`)!;
        inputValue!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    await act(async () => container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(database.signInWithPassword).toHaveBeenCalledWith({ email: "learner@example.com", password: "test-only-password" });
    await waitForChange(() => expectLocation(lesson));
    expect(database.signInWithOAuth).not.toHaveBeenCalled();
  });

  it("stays on the admin route across profile errors and opens it after a successful retry", async () => {
    database.readProfile
      .mockResolvedValueOnce({ data: null, error: profileError })
      .mockResolvedValueOnce({ data: null, error: profileError })
      .mockResolvedValueOnce({ data: { id: user.id, role: "admin", username: "admin" } });
    useAuthStore.getState().setAuthState(user, "authenticated");
    await renderAt("/learn/admin/hackathons");
    await waitForChange(() => expect(container.textContent).toContain("userProfile.errors.loadFailed"));
    expectLocation("/admin/hackathons");
    expect(database.insertProfile).not.toHaveBeenCalled();

    await act(async () => clickButton("actions.retry"));
    await waitForChange(() => expect(database.readProfile).toHaveBeenCalledTimes(2));
    await waitForChange(() => expect(container.textContent).toContain("userProfile.errors.loadFailed"));
    expectLocation("/admin/hackathons");

    await act(async () => clickButton("actions.retry"));
    await waitForChange(() => expect(container.textContent).toContain("Manage hackathons"));
    expectLocation("/admin/hackathons");
  });

  it("still redirects a student who opens the admin route", async () => {
    useAuthStore.getState().setAuthState(user, "authenticated");
    await renderAt("/learn/admin/hackathons");
    await waitForChange(() => expectLocation("/"));
  });

  it("still creates a student profile when the read succeeds with no row", async () => {
    database.readProfile.mockResolvedValueOnce({ data: null, error: null });
    database.insertProfile.mockImplementationOnce((profile) => ({
      select: () => ({ single: async () => ({ data: profile, error: null }) }),
    }));
    await expect(getProfileForUser(user)).resolves.toMatchObject({ id: user.id, role: "student" });
    expect(database.insertProfile).toHaveBeenCalledWith(expect.objectContaining({ id: user.id, role: "student" }));
  });
});
