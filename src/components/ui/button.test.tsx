// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Button } from "./button";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mount(ui: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  return {
    container,
    async render() {
      await act(async () => root.render(ui));
    },
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

const hierarchyCases = [
  { variant: "cta", hierarchy: "primary", token: "bg-button-primary" },
  {
    variant: "cta",
    hierarchy: "secondary",
    token: "border-button-secondary-border",
  },
  {
    variant: "cta",
    hierarchy: "tertiary",
    token: "text-button-tertiary-foreground",
  },
  {
    variant: "destructive",
    hierarchy: "primary",
    token: "bg-button-destructive-primary",
  },
  {
    variant: "destructive",
    hierarchy: "secondary",
    token: "border-button-destructive-secondary-border",
  },
  {
    variant: "destructive",
    hierarchy: "tertiary",
    token: "text-button-destructive-tertiary-foreground",
  },
] as const;

describe("Button", () => {
  it("defaults to CTA primary medium", () => {
    const markup = renderToStaticMarkup(<Button>Save</Button>);

    expect(markup).toContain("bg-button-primary");
    expect(markup).toContain("h-10");
    expect(markup).toContain("Save");
    expect(markup).toContain("cursor-pointer");
    expect(markup).toContain("disabled:cursor-not-allowed");
  });

  it.each(hierarchyCases)(
    "uses semantic color tokens for $variant $hierarchy",
    ({ variant, hierarchy, token }) => {
      const markup = renderToStaticMarkup(
        <Button variant={variant} hierarchy={hierarchy}>
          Run action
        </Button>,
      );

      expect(markup).toContain(token);
    },
  );

  it.each([
    { size: "large", height: "h-12", iconSize: "size-12" },
    { size: "medium", height: "h-10", iconSize: "size-10" },
    { size: "small", height: "h-8", iconSize: "size-8" },
    { size: "xsmall", height: "h-6", iconSize: "size-6" },
  ] as const)("supports the $size label and icon-only dimensions", ({ size, height, iconSize }) => {
    const labeled = renderToStaticMarkup(<Button size={size}>Run action</Button>);
    const iconOnly = renderToStaticMarkup(
      <Button size={size} iconOnly aria-label="Add item">
        <span aria-hidden="true">+</span>
      </Button>,
    );

    expect(labeled).toContain(height);
    expect(iconOnly).toContain(iconSize);
    expect(iconOnly).toContain('aria-label="Add item"');
  });

  it("uses the Figma 6px radius for xsmall buttons", () => {
    const markup = renderToStaticMarkup(<Button size="xsmall">Run action</Button>);

    expect(markup).toContain("rounded-sm");
    expect(markup).not.toMatch(/\brounded-md\b/);
  });

  const classTokens = (ui: ReactNode) => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(ui);
    return (host.firstElementChild?.getAttribute("class") ?? "").split(/\s+/);
  };
  const hierarchies = ["primary", "secondary", "tertiary"] as const;

  describe.each(["cta", "destructive"] as const)("%s geometry", (variant) => {
    it.each([
      { size: "large", padding: "px-3xl", radius: "rounded-lg" },
      { size: "medium", padding: "px-2xl", radius: "rounded-lg" },
      { size: "small", padding: "px-xl", radius: "rounded-md" },
      { size: "xsmall", padding: "px-md", radius: "rounded-sm" },
    ] as const)("shares the $size radius while only tertiary labels use 4px padding", ({ size, padding, radius }) => {
      for (const hierarchy of hierarchies) {
        const labeled = classTokens(<Button variant={variant} hierarchy={hierarchy} size={size}>Run</Button>);
        const iconOnly = classTokens(<Button variant={variant} hierarchy={hierarchy} size={size} iconOnly aria-label="Add">+</Button>);

        expect(labeled.filter((token) => token.startsWith("px-"))).toEqual([hierarchy === "tertiary" ? "px-xs" : padding]);
        expect(labeled.filter((token) => token.startsWith("rounded"))).toEqual([radius]);
        expect(iconOnly.filter((token) => token.startsWith("px-"))).toEqual(["px-0"]);
        expect(iconOnly.filter((token) => token.startsWith("rounded"))).toEqual([radius]);
      }
    });

    it("draws a border on secondary only and one shared focus ring", () => {
      for (const hierarchy of hierarchies) {
        const tokens = classTokens(<Button variant={variant} hierarchy={hierarchy}>Run</Button>);

        expect(tokens.includes("border-[1.2px]")).toBe(hierarchy === "secondary");
        expect(tokens.includes("border-0")).toBe(hierarchy !== "secondary");
        expect(tokens).toEqual(expect.arrayContaining(["aria-invalid:border", "focus-visible:ring-blue-700", "dark:focus-visible:ring-blue-400"]));
        expect(tokens.filter((token) => /ring-button-|ring-offset/.test(token))).toEqual([]);
      }
    });
  });

  it("uses the floating label colors", () => {
    const tokens = classTokens(<Button variant="floating">Run</Button>);

    expect(tokens).toEqual(expect.arrayContaining(["text-white", "disabled:text-neutral-500"]));
    expect(tokens).not.toContain("disabled:text-button-primary-disabled-foreground");
  });

  it("lets a call site pin the padding of a tertiary label", () => {
    const tokens = classTokens(<Button hierarchy="tertiary" size="small" className="px-xl">Run</Button>);

    expect(tokens.filter((token) => token.startsWith("px-"))).toEqual(["px-xl"]);
  });

  it.each([
    { size: "large", labelSize: "h-14", iconSize: "size-14" },
    { size: "medium", labelSize: "h-11", iconSize: "size-11" },
  ] as const)("supports floating $size buttons", ({ size, labelSize, iconSize }) => {
    const labeled = renderToStaticMarkup(
      <Button variant="floating" size={size}>
        Quick action
      </Button>,
    );
    const iconOnly = renderToStaticMarkup(
      <Button variant="floating" size={size} iconOnly aria-label="Open quick action">
        <span aria-hidden="true">+</span>
      </Button>,
    );

    expect(labeled).toContain("rounded-full");
    expect(labeled).toContain(labelSize);
    expect(iconOnly).toContain(iconSize);
    expect(iconOnly).toContain("shadow-button-floating-");
  });

  it("places optional leading and trailing icons around the label", () => {
    const markup = renderToStaticMarkup(
      <Button
        leadingIcon={<span>Leading icon</span>}
        trailingIcon={<span>Trailing icon</span>}
      >
        Button label
      </Button>,
    );

    const leadingIndex = markup.indexOf('data-icon="inline-start"');
    const labelIndex = markup.indexOf("Button label");
    const trailingIndex = markup.indexOf('data-icon="inline-end"');

    expect(leadingIndex).toBeGreaterThanOrEqual(0);
    expect(leadingIndex).toBeLessThan(labelIndex);
    expect(labelIndex).toBeLessThan(trailingIndex);
  });

  it.each([
    { variant: "cta", hierarchy: "secondary" },
    { variant: "cta", hierarchy: "tertiary" },
    { variant: "destructive", hierarchy: "secondary" },
    { variant: "destructive", hierarchy: "tertiary" },
  ] as const)("keeps the $variant $hierarchy disabled surface transparent", ({ variant, hierarchy }) => {
    const markup = renderToStaticMarkup(
      <Button variant={variant} hierarchy={hierarchy} disabled>
        Disabled action
      </Button>,
    );

    expect(markup).toContain("disabled:bg-transparent");
    expect(markup).toContain('disabled=""');
  });

  it("blocks click, keyboard, and focus behavior when disabled", async () => {
    const onClick = vi.fn();
    const onKeyDown = vi.fn();
    const view = mount(
      <Button disabled onClick={onClick} onKeyDown={onKeyDown}>
        Disabled action
      </Button>,
    );
    await view.render();

    const button = view.container.querySelector<HTMLButtonElement>("button");
    expect(button).not.toBeNull();

    await act(async () => {
      button?.focus();
      button?.click();
      button?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
      button?.dispatchEvent(
        new KeyboardEvent("keydown", { key: " ", bubbles: true }),
      );
    });

    expect(button?.disabled).toBe(true);
    expect(document.activeElement).not.toBe(button);
    expect(onClick).not.toHaveBeenCalled();
    expect(onKeyDown).not.toHaveBeenCalled();

    await view.unmount();
  });

  it("composes with a form and submits through the native button type", async () => {
    const onSubmit = vi.fn();
    const view = mount(
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        <input type="email" aria-label="Email address" />
        <Button type="submit" trailingIcon={<span>→</span>}>
          Submit form
        </Button>
      </form>,
    );
    await view.render();

    const button = view.container.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    );
    expect(view.container.querySelector('input[type="email"]')).not.toBeNull();
    expect(button).not.toBeNull();
    expect(view.container.querySelector('[data-icon="inline-end"]')).not.toBeNull();

    await act(async () => button?.click());

    expect(onSubmit).toHaveBeenCalledTimes(1);
    await view.unmount();
  });
});
