import { describe, expect, test } from "bun:test"
import { isRestrictedPageError, isRestrictedTabUrl, RESTRICTED_PAGE_MESSAGE } from "./restricted-page"

describe("restricted Chrome target detection", () => {
  test("flags browser-internal and foreign-extension page URLs", () => {
    for (const url of [
      "chrome://settings/passwords",
      "chrome://extensions",
      "chrome-extension://abcdefghijklmnopqrstuvwxyzabcdef/manifest.json",
      "chrome-extension://some-other-extension/panel.html",
      "chrome-untrusted://new-tab-page/",
      "devtools://devtools/bundled/inspector.html",
      "view-source:https://example.com",
      "edge://settings",
      "about:debugging",
      "about:addons",
    ]) {
      expect(isRestrictedTabUrl(url)).toBe(true)
    }
  })

  test("allows ordinary web pages and the browser panel's about:blank", () => {
    for (const url of [
      "https://example.com",
      "http://localhost:3000/path",
      "about:blank",
      "data:text/html,hello",
      "file:///tmp/page.html",
    ]) {
      expect(isRestrictedTabUrl(url)).toBe(false)
    }
  })

  test("treats missing or empty URLs as not restricted (authorization handles them)", () => {
    expect(isRestrictedTabUrl(undefined)).toBe(false)
    expect(isRestrictedTabUrl(null)).toBe(false)
    expect(isRestrictedTabUrl("")).toBe(false)
  })

  test("recognizes the raw Chromium foreign-extension error without leaking it", () => {
    expect(isRestrictedPageError("Cannot access a chrome-extension:// URL of different extension")).toBe(true)
    expect(isRestrictedPageError("Cannot access a chrome-extension:// URL of a different extension")).toBe(true)
    expect(isRestrictedPageError("Unchecked runtime.lastError: Cannot access a chrome-extension:// URL of different extension")).toBe(true)
    expect(isRestrictedPageError("Cannot access contents of url \"chrome://settings\"")).toBe(true)
    expect(isRestrictedPageError("some unrelated failure")).toBe(false)
    expect(RESTRICTED_PAGE_MESSAGE).not.toContain("chrome-extension")
  })
})
