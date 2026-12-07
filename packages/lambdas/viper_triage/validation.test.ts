import { safePrLink, isValidStatus, isValidIssueId, cleanComment, MAX_COMMENT_CHARS } from "./src/validation";

describe("safePrLink", () => {
  it("keeps http(s) URLs", () => {
    expect(safePrLink("https://github.com/x/y/pull/1")).toBe("https://github.com/x/y/pull/1");
    expect(safePrLink("http://example.com")).toBe("http://example.com");
  });
  it("rejects javascript: and other schemes", () => {
    expect(safePrLink("javascript:alert(1)")).toBeUndefined();
    expect(safePrLink("data:text/html,x")).toBeUndefined();
    expect(safePrLink("ftp://x")).toBeUndefined();
  });
  it("rejects non-strings and trims to 500 chars", () => {
    expect(safePrLink(123)).toBeUndefined();
    expect(safePrLink("https://" + "a".repeat(600))?.length).toBe(500);
  });
});

describe("isValidStatus", () => {
  it("allows the three statuses only", () => {
    expect(isValidStatus("open")).toBe(true);
    expect(isValidStatus("resolved")).toBe(true);
    expect(isValidStatus("accepted")).toBe(true);
    expect(isValidStatus("deleted")).toBe(false);
    expect(isValidStatus(1)).toBe(false);
  });
});

describe("isValidIssueId", () => {
  it("accepts VIP ids, rejects traversal / oversize", () => {
    expect(isValidIssueId("VIP-abc123")).toBe(true);
    expect(isValidIssueId("../etc")).toBe(false);
    expect(isValidIssueId("a/b")).toBe(false);
    expect(isValidIssueId("x".repeat(65))).toBe(false);
    expect(isValidIssueId("")).toBe(false);
  });
});

describe("cleanComment", () => {
  it("trims, rejects empty and over-length", () => {
    expect(cleanComment("  hi  ")).toBe("hi");
    expect(cleanComment("   ")).toBeUndefined();
    expect(cleanComment("x".repeat(MAX_COMMENT_CHARS + 1))).toBeUndefined();
    expect(cleanComment(42)).toBeUndefined();
  });
});
