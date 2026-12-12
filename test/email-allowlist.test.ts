import { describe, expect, it } from "vitest";
import { emailAllowed, emailAllowlist } from "../src/auth/email-allowlist.ts";

describe("emailAllowlist / emailAllowed", () => {
  it("is no narrowing when the list is unset", () => {
    expect(emailAllowlist(undefined)).toBeNull();
    expect(emailAllowed(null, "anyone@example.com")).toBe(true);
  });

  it("compares case-folded and trimmed, on both sides", () => {
    const allow = emailAllowlist([" Someone@Example.com "]);
    expect(emailAllowed(allow, "someone@example.com")).toBe(true);
    expect(emailAllowed(allow, "SOMEONE@EXAMPLE.COM ")).toBe(true);
    expect(emailAllowed(allow, "someone.else@example.com")).toBe(false);
  });

  it("refuses an identity with no address once a list is set", () => {
    const allow = emailAllowlist(["someone@example.com"]);
    expect(emailAllowed(allow, undefined)).toBe(false);
    expect(emailAllowed(allow, "")).toBe(false);
  });
});
