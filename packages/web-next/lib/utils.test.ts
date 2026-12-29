import { describe, expect, it } from "vitest"
import { sanitizeExternalHttpUrl } from "./utils"

describe("sanitizeExternalHttpUrl", () => {
  it("allows http and https URLs", () => {
    expect(sanitizeExternalHttpUrl("https://example.com/path?a=1#frag")).toBe(
      "https://example.com/path?a=1#frag"
    )
    expect(sanitizeExternalHttpUrl("http://localhost:3000/callback")).toBe(
      "http://localhost:3000/callback"
    )
    expect(sanitizeExternalHttpUrl("  HTTPS://EXAMPLE.COM/auth  ")).toBe(
      "https://example.com/auth"
    )
  })

  it("rejects dangerous or non-http(s) schemes", () => {
    expect(sanitizeExternalHttpUrl("javascript:alert(1)")).toBeNull()
    expect(sanitizeExternalHttpUrl("JAVASCRIPT:alert(1)")).toBeNull()
    expect(sanitizeExternalHttpUrl("java\nscript:alert(1)")).toBeNull()
    expect(
      sanitizeExternalHttpUrl("data:text/html,<script>alert(1)</script>")
    ).toBeNull()
    expect(sanitizeExternalHttpUrl("vbscript:msgbox(1)")).toBeNull()
    expect(sanitizeExternalHttpUrl("file:///etc/passwd")).toBeNull()
    expect(sanitizeExternalHttpUrl("ftp://example.com/file")).toBeNull()
  })

  it("rejects empty, nullish, relative, and malformed URLs", () => {
    expect(sanitizeExternalHttpUrl(null)).toBeNull()
    expect(sanitizeExternalHttpUrl(undefined)).toBeNull()
    expect(sanitizeExternalHttpUrl("")).toBeNull()
    expect(sanitizeExternalHttpUrl("   ")).toBeNull()
    expect(sanitizeExternalHttpUrl("/relative/path")).toBeNull()
    expect(sanitizeExternalHttpUrl("//evil.example.com")).toBeNull()
    expect(sanitizeExternalHttpUrl("not a url")).toBeNull()
  })
})
