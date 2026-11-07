import { describe, expect, test } from "bun:test"
import { nativeNotificationTarget, windowsNotificationToastXml } from "./notification-target-policy"

// Parse/serialize tests are independent from Electron native toast delivery.
describe("OpenFork notification activation target", () => {
  test("accepts only well-formed local session destinations", () => {
    const link = "opencode://open-session?directory=C%3A%5Cmy%20work%5Cx%26y&session=ses_abc123"
    expect(nativeNotificationTarget(link)).toBe(link)
    const scoped = link + "&server=sidecar"
    expect(nativeNotificationTarget(scoped)).toBe(scoped)
    for (const bad of [
      "https://example.com", "opencode://open-project?directory=/a",
      "opencode://open-session?directory=/a", "opencode://open-session?session=ses_1",
      "opencode://open-session?directory=/a&session=../../etc",
      "opencode://open-session?directory=/a&session=ses_x#fragment",
      "opencode://open-session?directory=/a&session=ses_x&other=1",
      "opencode://open-session?directory=relative&session=ses_x",
    ]) {
      expect(nativeNotificationTarget(bad)).toBeUndefined()
    }
  })

  test("escapes toast XML without damaging the encoded navigation target", () => {
    const link = "opencode://open-session?directory=C%3A%5Cdir%26name&session=ses_123"
    const xml = windowsNotificationToastXml({ title: 'A <B> & "C"', body: "A's work", deepLink: link })
    expect(xml).toContain("launch=\"opencode://open-session?directory=C%3A%5Cdir%26name&amp;session=ses_123\"")
    expect(xml).toContain("A &lt;B&gt; &amp; &quot;C&quot;")
    expect(xml).toContain("A&apos;s work")
    expect(windowsNotificationToastXml({ title: "x", body: "y", deepLink: "https://example.com" })).toBeUndefined()
  })
})
