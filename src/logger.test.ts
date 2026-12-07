import { describe, expect, it } from "vitest";
import { MAX_LOGGED_STRING_LENGTH, sanitize } from "./logger";

describe("sanitize", () => {
  it("keeps printable strings", () => {
    expect(sanitize("näme/späce 🎥")).toBe("näme/späce 🎥");
  });

  it("escapes control and bidi characters", () => {
    expect(sanitize("a\nb\u001b[31m\u007f\u0085\u202e\u2028")).toBe(
      "a\\u000ab\\u001b[31m\\u007f\\u0085\\u202e\\u2028",
    );
  });

  it("truncates long strings", () => {
    const s = "x".repeat(MAX_LOGGED_STRING_LENGTH + 10);
    expect(sanitize(s)).toBe(
      `${"x".repeat(MAX_LOGGED_STRING_LENGTH)}...(${s.length} chars)`,
    );
    expect(sanitize("abcdef", 3)).toBe("abc...(6 chars)");
  });
});
