import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Layout hacks that only worked with the old, wider Button padding and border.
const SOURCE_ROOT = fileURLToPath(new URL("../", import.meta.url));

type Element = { at: string; tag: string; attrs: Map<string, string>; content: string };

const elements: Element[] = readdirSync(SOURCE_ROOT, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".tsx") && !file.endsWith(".test.tsx"))
  .flatMap((file) => {
    const source = ts.createSourceFile(file, readFileSync(`${SOURCE_ROOT}/${file}`, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const found: Element[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName.getText(source);
        if (tag === "Button" || tag === "DialogFooter") {
          const attrs = new Map<string, string>();
          for (const attribute of node.attributes.properties) {
            if (ts.isJsxAttribute(attribute)) attrs.set(attribute.name.getText(source), attribute.initializer?.getText(source) ?? "true");
          }
          const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
          const content = ts.isJsxOpeningElement(node) ? node.parent.getText(source) : "";
          found.push({ at: `${file.replaceAll("\\", "/")}:${line}`, tag, attrs, content });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  });

// Class names written as string literals inside className, including cn() and ternaries.
const classes = (element: Element) =>
  (element.attrs.get("className")?.match(/"[^"]*"|'[^']*'|`[^`]*`/g) ?? []).flatMap((literal) => literal.slice(1, -1).split(/\s+/));

const buttons = elements.filter((element) => element.tag === "Button");
const labelled = buttons.filter((element) => !element.attrs.has("iconOnly"));
const offenders = (list: Element[], isBroken: (element: Element) => boolean) => list.filter(isBroken).map((element) => element.at);

describe("Button spacing at call sites", () => {
  it("finds the Buttons it is meant to check", () => {
    expect(buttons.length).toBeGreaterThan(300);
  });

  it("does not pull a labelled tertiary Button outward with a negative margin", () => {
    // ContestNew.tsx is not imported anywhere, so no user can see its layout.
    const tertiary = labelled.filter((element) => element.attrs.get("hierarchy") === '"tertiary"'
      && !element.at.startsWith("pages/hackathon-detail/ContestNew.tsx:"));

    expect(offenders(tertiary, (element) => classes(element).some((token) => /^(.*:)?-m[xlr]?-/.test(token)))).toEqual([]);
  });

  it("pins the padding when a Button switches to or from tertiary", () => {
    const switching = labelled.filter((element) => /^\{.*\?.*"tertiary"/.test(element.attrs.get("hierarchy") ?? ""));

    expect(switching.length).toBeGreaterThan(0);
    expect(offenders(switching, (element) => !classes(element).some((token) => token.startsWith("px-")))).toEqual([]);
  });

  it("gives a width to every border color set on a primary or tertiary Button", () => {
    const borderless = buttons.filter((element) => /^"(primary|tertiary)"$/.test(element.attrs.get("hierarchy") ?? '"primary"'));
    const colorOnly = (tokens: string[]) =>
      tokens.some((token) => /^border-(?!0$|\d|\[|[xytrbl](-|$)|none$)/.test(token))
      && !tokens.some((token) => /^border(-[xytrbl])?(-(\d+|\[[\d.]+px\]))?$/.test(token));

    expect(offenders(borderless, (element) => colorOnly(classes(element)))).toEqual([]);
  });

  it("keeps a gap in dialog footers that hold a tertiary Button", () => {
    const footers = elements.filter((element) => element.tag === "DialogFooter" && element.content.includes('hierarchy="tertiary"'));

    // Today only the image cropper has one; the check stops a zero gap from coming back.
    expect(footers.length).toBeGreaterThan(0);
    expect(offenders(footers, (element) => classes(element).some((token) => /^(.*:)?gap(-x)?-0$/.test(token)))).toEqual([]);
  });
});
