import { describe, expect, test } from "bun:test"
import type { OxpCloudflareAttachmentView, OxpOpenAIAttachmentView } from "@/oxp/platform"
import {
  canSaveOxpAttachmentDraft,
  isOxpAttachmentActive,
  isOxpAttachmentConnectable,
  oxpAttachmentIdentifier,
  summarizeOxpAttachments,
  verifiedOxpAttachmentUrl,
} from "./oxp"

const openai: OxpOpenAIAttachmentView = {
  id: "openai-primary",
  kind: "openai",
  label: "OpenAI primary",
  tunnelID: `tunnel_${"a".repeat(32)}`,
  autoConnect: true,
  state: "disconnected",
  credentialPresent: true,
}

const cloudflare: OxpCloudflareAttachmentView = {
  id: "cloudflare-primary",
  kind: "cloudflare",
  label: "Cloudflare primary",
  hostname: "mcp.example.com",
  autoConnect: false,
  state: "disconnected",
  credentialPresent: true,
}

describe("OXP attachment presentation", () => {
  test("aggregates availability without hiding partial failures", () => {
    expect(summarizeOxpAttachments([])).toEqual({ state: "disconnected", active: 0, total: 0 })
    expect(summarizeOxpAttachments([openai, { ...cloudflare, state: "starting" }])).toEqual({
      state: "starting",
      active: 1,
      total: 2,
    })
    expect(summarizeOxpAttachments([{ ...openai, state: "connected" }, { ...cloudflare, state: "auth-failed" }])).toEqual({
      state: "connected",
      active: 1,
      total: 2,
    })
    expect(summarizeOxpAttachments([{ ...openai, state: "offline" }, { ...cloudflare, state: "unavailable" }])).toEqual({
      state: "offline",
      active: 1,
      total: 2,
    })
  })

  test("derives lifecycle and connect readiness from each record", () => {
    expect(isOxpAttachmentActive("starting")).toBe(true)
    expect(isOxpAttachmentActive("connected")).toBe(true)
    expect(isOxpAttachmentActive("offline")).toBe(true)
    expect(isOxpAttachmentActive("auth-failed")).toBe(false)
    expect(isOxpAttachmentConnectable(openai)).toBe(true)
    expect(isOxpAttachmentConnectable({ ...openai, credentialPresent: false })).toBe(false)
    expect(isOxpAttachmentConnectable({ ...openai, tunnelID: "" })).toBe(false)
    expect(isOxpAttachmentConnectable(cloudflare)).toBe(true)
    expect(isOxpAttachmentConnectable({ ...cloudflare, hostname: "" })).toBe(true)
    expect(oxpAttachmentIdentifier(openai)).toBe(openai.tunnelID)
    expect(oxpAttachmentIdentifier(cloudflare)).toBe(cloudflare.hostname)
  })

  test("requires a hostname, entered token, or existing credential for Cloudflare drafts", () => {
    expect(canSaveOxpAttachmentDraft("openai", { tunnelID: "", hostname: "" }, false)).toBe(false)
    expect(canSaveOxpAttachmentDraft("openai", { tunnelID: openai.tunnelID, hostname: "" }, false)).toBe(true)
    expect(canSaveOxpAttachmentDraft("cloudflare", { tunnelID: "", hostname: "" }, false, false)).toBe(false)
    expect(canSaveOxpAttachmentDraft("cloudflare", { tunnelID: "", hostname: "" }, true, false)).toBe(true)
    expect(canSaveOxpAttachmentDraft("cloudflare", { tunnelID: "", hostname: "" }, false, true)).toBe(true)
    expect(canSaveOxpAttachmentDraft("cloudflare", { tunnelID: "", hostname: cloudflare.hostname }, false, false)).toBe(true)
  })

  test("copies only a connected HTTPS URL for the matching Cloudflare hostname", () => {
    const publicUrl = "https://mcp.example.com/mcp/route-token"
    expect(verifiedOxpAttachmentUrl({ ...cloudflare, state: "connected", publicUrl })).toBe(publicUrl)
    expect(verifiedOxpAttachmentUrl({ ...cloudflare, state: "offline", publicUrl })).toBeUndefined()
    expect(verifiedOxpAttachmentUrl({ ...cloudflare, state: "connected", publicUrl: "http://mcp.example.com/mcp/route" })).toBeUndefined()
    expect(verifiedOxpAttachmentUrl({ ...cloudflare, state: "connected", publicUrl: "https://other.example.com/mcp/route" })).toBeUndefined()
    expect(verifiedOxpAttachmentUrl({ ...cloudflare, state: "connected", publicUrl: "https://user:pass@mcp.example.com/mcp/route" })).toBeUndefined()
    expect(verifiedOxpAttachmentUrl({ ...cloudflare, state: "connected", publicUrl: "not a url" })).toBeUndefined()
  })

  test("uses the v2 attachment API instead of singleton forms", async () => {
    const source = await Bun.file(new URL("./oxp.tsx", import.meta.url)).text()
    expect(source).toContain("api.saveAttachment(input)")
    expect(source).toContain("api.clearAttachmentSecret(attachmentID)")
    expect(source).toContain("api.deleteAttachment(attachment.id)")
    expect(source).toContain("api.connectAttachment(attachment.id)")
    expect(source).toContain("api.disconnectAttachment(attachment.id)")
    expect(source).not.toContain("current().cloudflare")
    expect(source).not.toContain("setCloudflareTunnelToken")
  })

  test("isolates labels and LTR transport identifiers without physical row reversal", async () => {
    const source = await Bun.file(new URL("./oxp.tsx", import.meta.url)).text()
    const css = await Bun.file(new URL("./settings-v2.css", import.meta.url)).text()
    const start = css.indexOf(".settings-v2-oxp-attachment-row")
    const end = css.indexOf(".settings-v2-oxp-diagnostics", start)
    const block = css.slice(start, end)

    expect(source).toContain('dir="auto"')
    expect(source).toContain('dir="ltr"')
    expect(source).not.toContain("row-reverse")
    expect(block).not.toContain("row-reverse")
    expect(block).not.toMatch(/(?:^|[;{\n])\s*(?:left|right)\s*:/m)
    expect(block).toContain("padding-inline-start")
    expect(block).toContain("unicode-bidi: isolate")
    expect(block).toContain("overflow-wrap: anywhere")
  })
})
