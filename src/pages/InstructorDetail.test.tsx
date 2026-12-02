// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import InstructorDetail from "./InstructorDetail";
import { getPublicProfileById } from "@/lib/profile";
import { getPublishedCoursesByInstructor } from "@/lib/courses";
import type { PublicProfile } from "@/types/database";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => undefined },
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "vi" },
  }),
}));
vi.mock("@/lib/profile", () => ({ getPublicProfileById: vi.fn() }));
vi.mock("@/lib/courses", () => ({ getPublishedCoursesByInstructor: vi.fn() }));
vi.mock("@/components/navigation/PageTitle", () => ({ useDynamicPageTitle: vi.fn() }));
vi.mock("@/hooks/usePageMeta", () => ({ usePageMeta: vi.fn() }));

const INSTRUCTOR_ID = "11111111-1111-4111-8111-111111111111";
const cleanups: Array<() => void> = [];

afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.clearAllMocks();
});

async function mount(profile: PublicProfile) {
  vi.mocked(getPublicProfileById).mockResolvedValue(profile);
  vi.mocked(getPublishedCoursesByInstructor).mockResolvedValue([]);

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  cleanups.push(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
  });

  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[`/instructors/${INSTRUCTOR_ID}`]}>
          <Routes>
            <Route path="/instructors/:id" element={<InstructorDetail />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
  });
  return container;
}

describe("InstructorDetail", () => {
  it("prioritizes instructor_bio and instructor_website and renders full Markdown bio without clamping", async () => {
    const container = await mount({
      id: INSTRUCTOR_ID,
      role: "instructor",
      full_name: "Lead Mentor",
      username: "lead_mentor",
      bio: "Old student bio",
      website: "https://old.example.com",
      instructor_bio: "Line 1 **bold**\n\nLine 2\n\nLine 3\n\nLine 4\n\nLine 5",
      instructor_website: "https://instructor.example.com",
    } as PublicProfile);

    const links = [...container.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(links).toContain("https://instructor.example.com");
    expect(links).not.toContain("https://old.example.com");
    expect(container.querySelector("strong")?.textContent).toBe("bold");
    expect(container.textContent).toContain("Line 5");
    expect(container.querySelector(".line-clamp-4")).toBeNull();
  });

  it("falls back to profile.bio and profile.website when instructor fields are blank", async () => {
    const container = await mount({
      id: INSTRUCTOR_ID,
      role: "instructor",
      full_name: "Fallback Mentor",
      username: "fallback_mentor",
      bio: "Fallback **profile** bio",
      website: "https://fallback.example.com",
      instructor_bio: "   ",
      instructor_website: "   ",
    } as PublicProfile);

    const links = [...container.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(links).toContain("https://fallback.example.com");
    expect(container.querySelector("strong")?.textContent).toBe("profile");
  });
});
