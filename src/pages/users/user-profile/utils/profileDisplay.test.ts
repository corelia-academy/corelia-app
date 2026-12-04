import { describe, expect, it } from "vitest";
import {
  findDuplicateLinkSlots,
  normalizeProfileUrlKey,
  readableProfileMarkdown,
} from "./profileDisplay";

describe("readableProfileMarkdown", () => {
  it("preserves line breaks and tabs while stripping hidden control characters", () => {
    const input = "Line 1\r\n\r\n- **Item\u200B 1**\r\n\t- Sub item\u0007";
    expect(readableProfileMarkdown(input)).toBe("Line 1\n\n- **Item 1**\n\t- Sub item");
  });

  it("keeps nested list indentation and joined emoji", () => {
    const input = "Dev \u{1F468}\u200D\u{1F4BB}\n\n- Topic\n  - Child";
    expect(readableProfileMarkdown(input)).toBe(input);
  });

  it("returns null for empty, whitespace-only, or punctuation-only strings", () => {
    expect(readableProfileMarkdown(null)).toBeNull();
    expect(readableProfileMarkdown("   \n\t  ")).toBeNull();
    expect(readableProfileMarkdown("--- *** !!!")).toBeNull();
  });
});

describe("normalizeProfileUrlKey", () => {
  it("canonicalizes scheme/host case, default ports, dot-segments, and trailing slashes", () => {
    expect(normalizeProfileUrlKey("  HTTPS://GITHUB.COM:443/corelia/  ")).toBe("https://github.com/corelia");
    expect(normalizeProfileUrlKey("HTTP://Example.COM:80/a/./b/../c///")).toBe("http://example.com/a/c");
    expect(normalizeProfileUrlKey("https://corelia.academy/")).toBe("https://corelia.academy");
  });

  it("preserves non-default ports, protocol distinction, and case-sensitive paths, queries, and hashes", () => {
    expect(normalizeProfileUrlKey("https://example.com:8443/Team/Corelia?Tab=Bio#Top"))
      .toBe("https://example.com:8443/Team/Corelia?Tab=Bio#Top");
    expect(normalizeProfileUrlKey("https://youtu.be/AbC")).not.toBe(
      normalizeProfileUrlKey("https://youtu.be/abc"),
    );
    expect(normalizeProfileUrlKey("http://corelia.academy")).not.toBe(
      normalizeProfileUrlKey("https://corelia.academy"),
    );
  });

  it("falls back to trimmed raw text for incomplete or non-http URLs", () => {
    expect(normalizeProfileUrlKey("   ")).toBe("");
    expect(normalizeProfileUrlKey("  github.com/corelia  ")).toBe("github.com/corelia");
    expect(normalizeProfileUrlKey(" mailto:hi@corelia.academy ")).toBe("mailto:hi@corelia.academy");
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

  it("detects duplicates across scheme/host case, default port, and trailing slash without false positives on path case or query", () => {
    const result = findDuplicateLinkSlots([
      { id: "a", url: "https://github.com/corelia" },
      { id: "b", url: "https://GITHUB.com/corelia" },
      { id: "c", url: "HTTPS://GitHub.com:443/corelia/" },
      { id: "d", url: "https://youtu.be/AbC" },
      { id: "e", url: "https://youtu.be/abc" },
      { id: "f", url: "https://github.com/corelia?tab=repositories" },
    ]);

    expect(result.get("a")).toEqual({ slotNumber: 1, duplicateOf: null });
    expect(result.get("b")).toEqual({ slotNumber: 2, duplicateOf: 1 });
    expect(result.get("c")).toEqual({ slotNumber: 3, duplicateOf: 1 });
    expect(result.get("d")).toBeUndefined();
    expect(result.get("e")).toBeUndefined();
    expect(result.get("f")).toBeUndefined();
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
