import { readFileSync } from "node:fs";
import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";

const stylesheet = readFileSync(
  new URL("../styles/public-ui.css", import.meta.url),
  "utf8",
);

describe("public UI input focus outline", () => {
  it("leaves the shared Input focus ring to its own control wrapper", () => {
    expect(stylesheet).toContain(
      '.public-ui :is(a:not([data-slot="button"]), button:not([data-slot="button"]), input:not([data-slot="input"]), select, summary):focus-visible',
    );
    expect(stylesheet).not.toContain(
      ".public-ui :is(a, button, input, select, summary):focus-visible",
    );
  });
});

const rules = [...stylesheet.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map(([, selector, body]) => ({ selector: selector.trim(), body }));

const { document } = new Window();

function matching(html: string, declaration: RegExp) {
  document.body.innerHTML = `<div class="public-ui"><div class="public-content">${html}</div></div><div class="public-status">${html}</div>`;
  const targets = [...document.querySelectorAll("[data-target]")];
  return rules.filter(
    (rule) => declaration.test(rule.body)
      && targets.some((target) => target.matches(rule.selector.replaceAll(":focus-visible", ""))),
  );
}

describe("public UI leaves the shared Button alone", () => {
  const sharedButtons = '<button data-target data-slot="button">A</button><a data-target data-slot="button" href="/">B</a>';

  it.each([
    { name: "forces a 44px height", declaration: /min-height:\s*44px/ },
    { name: "adds a second focus outline", declaration: /outline:\s*2px/ },
  ])("never $name on it", ({ declaration }) => {
    expect(matching(sharedButtons, declaration).map((rule) => rule.selector)).toEqual([]);
    expect(matching("<button data-target>native</button>", declaration).length).toBeGreaterThan(0);
  });
});
