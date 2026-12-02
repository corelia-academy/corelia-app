import { describe, expect, it } from "vitest";
import { findDuplicateLinkSlots, readableProfileMarkdown } from "./profileDisplay";

describe("readableProfileMarkdown", () => {
  it("preserves line breaks and tabs while stripping hidden control characters", () => {
    const input = "Line 1\r\n\r\n- **Item\u200B 1**\r\n\t- Sub item\u0007";
    expect(readableProfileMarkdown(input)).toBe("Line 1\n\n- **Item 1**\n\t- Sub item");
  });

  it("returns null for empty, whitespace-only, or punctuation-only strings", () => {
    expect(readableProfileMarkdown(null)).toBeNull();
    expect(readableProfileMarkdown("   \n\t  ")).toBeNull();
    expect(readableProfileMarkdown("--- *** !!!")).toBeNull();
  });
});

describe("findDuplicateLinkSlots", () => {
  it("marks first slot as anchor and later matching slots as duplicates using 1-based positions", () => {
    const result = findDuplicateLinkSlots([
      { id: "link-0", url: " https://github.com/corelia " },
      { id: "link-1", url: "https://linkedin.com/in/corelia" },
      { id: "website", url: "https://github.com/corelia" },
      { id: "link-2", url: "https://github.com/corelia" },
      { id: "link-3", url: "   " },
    ]);

    expect(result.get("link-0")).toEqual({ slotNumber: 1, duplicateOf: null });
    expect(result.get("link-1")).toBeUndefined();
    expect(result.get("website")).toEqual({ slotNumber: 3, duplicateOf: 1 });
    expect(result.get("link-2")).toEqual({ slotNumber: 4, duplicateOf: 1 });
    expect(result.get("link-3")).toBeUndefined();
  });

  it("tracks multiple independent duplicate groups", () => {
    const result = findDuplicateLinkSlots([
      { id: "a", url: "https://a.dev" },
      { id: "b", url: "https://b.dev" },
      { id: "c", url: "https://b.dev" },
      { id: "d", url: "https://a.dev" },
    ]);

    expect(result.get("a")).toEqual({ slotNumber: 1, duplicateOf: null });
    expect(result.get("d")).toEqual({ slotNumber: 4, duplicateOf: 1 });
    expect(result.get("b")).toEqual({ slotNumber: 2, duplicateOf: null });
    expect(result.get("c")).toEqual({ slotNumber: 3, duplicateOf: 2 });
  });
});
