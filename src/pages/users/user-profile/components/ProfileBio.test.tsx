// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProfileBio } from "./ProfileBio";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.restoreAllMocks();
});

async function mount(content: string) {
  const container = document.createElement("div");
  const root = createRoot(container);
  cleanups.push(() => {
    act(() => root.unmount());
  });
  await act(async () => {
    root.render(<ProfileBio content={content} />);
  });
  return { container };
}

describe("ProfileBio", () => {
  it("toggles overflowing bio between collapsed and expanded states using tertiary Button", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(220);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(88);

    const { container } = await mount(
      "Line 1\n\nLine 2\n\nLine 3\n\nLine 4\n\nLine 5 **bold**",
    );

    const bioWrapper = container.querySelector<HTMLElement>('[data-slot="profile-bio"]')!;
    const toggle = container.querySelector<HTMLButtonElement>('button[data-slot="button"]')!;

    expect(bioWrapper.className).toContain("line-clamp-4");
    expect(toggle.textContent).toBe("userProfile.actions.showMoreBio");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.className).toContain("aria-expanded:bg-transparent");

    await act(async () => toggle.click());
    expect(bioWrapper.className).not.toContain("line-clamp-4");
    expect(toggle.textContent).toBe("userProfile.actions.hideBio");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    await act(async () => toggle.click());
    expect(bioWrapper.className).toContain("line-clamp-4");
    expect(toggle.textContent).toBe("userProfile.actions.showMoreBio");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("does not render a toggle button when bio does not overflow", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(44);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(44);

    const { container } = await mount("Short profile bio.");

    const bioWrapper = container.querySelector<HTMLElement>('[data-slot="profile-bio"]')!;
    expect(bioWrapper.className).toContain("line-clamp-4");
    expect(container.querySelector("button")).toBeNull();
  });

  it("updates toggle visibility via ResizeObserver and disconnects on unmount", async () => {
    let resizeCallback: (() => void) | null = null;
    const disconnect = vi.fn();
    const observe = vi.fn();
    const originalResizeObserver = globalThis.ResizeObserver;

    class MockResizeObserver {
      constructor(cb: () => void) {
        resizeCallback = cb;
      }
      observe = observe;
      disconnect = disconnect;
      unobserve = vi.fn();
    }

    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let scrollHeight = 44;
    let clientHeight = 44;
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => scrollHeight);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => clientHeight);

    try {
      const { container } = await mount("Responsive profile bio text.");
      expect(observe).toHaveBeenCalledTimes(1);
      expect(container.querySelector("button")).toBeNull();

      scrollHeight = 200;
      clientHeight = 104;
      await act(async () => resizeCallback?.());
      expect(container.querySelector("button")?.textContent).toBe("userProfile.actions.showMoreBio");

      scrollHeight = 52;
      clientHeight = 52;
      await act(async () => resizeCallback?.());
      expect(container.querySelector("button")).toBeNull();

      cleanups.splice(0).forEach((cleanup) => cleanup());
      expect(disconnect).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });
});
