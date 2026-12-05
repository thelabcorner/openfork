import { afterEach, describe, expect, test } from "bun:test"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { OxpDesktopConfigStore, isValidCloudflareHostname, isValidTunnelID } from "./config"
import {
  OXP_CLOUDFLARE_PRIMARY_ATTACHMENT_ID,
  OXP_MAX_ATTACHMENTS,
  OXP_OPENAI_PRIMARY_ATTACHMENT_ID,
} from "./attachments"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })))
})

async function store() {
  const root = path.join(os.tmpdir(), `openfork-oxp-desktop-${randomUUID()}`)
  roots.push(root)
  await fs.mkdir(root, { recursive: true })
  const value = new OxpDesktopConfigStore(root)
  await value.initialize()
  return { root, value }
}

describe("OXP desktop config", () => {
  test("defaults to disabled background behavior and no tunnel identity", async () => {
    const { value } = await store()
    expect(value.get()).toEqual({
      version: 1,
      tunnelID: "",
      cloudflareHostname: "",
      cloudflareAutoConnect: false,
      attachments: [],
      lifecycle: { autoConnect: false, launchAtLogin: false, startHidden: false, closeToTray: false },
      migration: {},
    })
  })

  test("persists validated non-secret tunnel and lifecycle settings atomically", async () => {
    const { root, value } = await store()
    const tunnelID = `tunnel_${"a".repeat(32)}`
    await value.setTunnelID(tunnelID)
    await value.setLifecycle({ autoConnect: true, closeToTray: true })
    const reloaded = new OxpDesktopConfigStore(root)
    await reloaded.initialize()
    expect(reloaded.get().tunnelID).toBe(tunnelID)
    expect(reloaded.get().lifecycle.autoConnect).toBe(true)
    expect(reloaded.get().lifecycle.closeToTray).toBe(true)
    expect(reloaded.get().attachments).toEqual([{
      id: OXP_OPENAI_PRIMARY_ATTACHMENT_ID,
      kind: "openai",
      label: "OpenAI",
      tunnelID,
      autoConnect: true,
    }])
    expect(JSON.parse(await fs.readFile(path.join(root, "oxp-desktop.json"), "utf8"))).not.toHaveProperty("apiKey")
    expect(JSON.parse(await fs.readFile(path.join(root, "oxp-desktop.json"), "utf8"))).not.toHaveProperty("attachments")
  })

  test("rejects malformed tunnel identifiers", async () => {
    const { value } = await store()
    expect(isValidTunnelID(`tunnel_${"0".repeat(32)}`)).toBe(true)
    // OpenAI tunnel-client v0.0.17+ accepts a four-character namespace, and
    // both legacy and namespaced suffixes use lowercase ASCII letters/digits.
    const namespaced = `tunnel_ab12_${"z".repeat(32)}`
    expect(isValidTunnelID(namespaced)).toBe(true)
    expect(isValidTunnelID(`tunnel_${"z".repeat(32)}`)).toBe(true)
    for (const invalid of [
      `tunnel_a1_${"z".repeat(32)}`,
      `tunnel_abcde_${"z".repeat(32)}`,
      `tunnel_AB12_${"z".repeat(32)}`,
      `tunnel_ab12_${"Z".repeat(32)}`,
      `tunnel_ab12_${"z".repeat(31)}`,
      `tunnel_ab12_${"z".repeat(32)}_extra`,
      `tunnel_ab-2_${"z".repeat(32)}`,
    ]) expect(isValidTunnelID(invalid)).toBe(false)
    await value.setTunnelID(namespaced)
    expect(value.get().tunnelID).toBe(namespaced)
    await expect(value.setTunnelID("not-a-tunnel")).rejects.toThrow(/Tunnel ID/)
  })

  test("persists the public Cloudflare hostname and backup auto-connect preference", async () => {
    const { root, value } = await store()
    expect(isValidCloudflareHostname("mcp.example.com")).toBe(true)
    expect(isValidCloudflareHostname("https://mcp.example.com/path")).toBe(false)
    await value.setCloudflareHostname("MCP.Example.com")
    await value.setCloudflareAutoConnect(true)
    const reloaded = new OxpDesktopConfigStore(root)
    await reloaded.initialize()
    expect(reloaded.get().cloudflareHostname).toBe("mcp.example.com")
    expect(reloaded.get().cloudflareAutoConnect).toBe(true)
    await expect(value.setCloudflareHostname("bad host")).rejects.toThrow(/hostname/i)
  })

  test("serializes the full read-modify-write transaction for concurrent settings changes", async () => {
    const { value } = await store()
    const tunnelID = `tunnel_${"b".repeat(32)}`
    await Promise.all([
      value.setTunnelID(tunnelID),
      value.setLifecycle({ autoConnect: true }),
      value.setLifecycle({ closeToTray: true }),
    ])
    expect(value.get()).toEqual({
      version: 1,
      tunnelID,
      cloudflareHostname: "",
      cloudflareAutoConnect: false,
      attachments: [{
        id: OXP_OPENAI_PRIMARY_ATTACHMENT_ID,
        kind: "openai",
        label: "OpenAI",
        tunnelID,
        autoConnect: true,
      }],
      lifecycle: { autoConnect: true, launchAtLogin: false, startHidden: false, closeToTray: true },
      migration: {},
    })
  })

  test("persists migration provenance without ever embedding credentials", async () => {
    const { root, value } = await store()
    const sourceFile = path.join(root, "localmcp-chat.json")
    const tunnelID = `tunnel_${"c".repeat(32)}`
    await value.applyLegacyMigration({
      sourceFile,
      tunnelID,
      lifecycle: { autoConnect: true, launchAtLogin: true, startHidden: true, closeToTray: true },
      importedAt: 1234,
    })
    await value.markLegacyRetired(5678)

    const current = value.get()
    expect(current.tunnelID).toBe(tunnelID)
    expect(current.migration).toEqual({ localMcpConfigPath: sourceFile, importedAt: 1234, retiredAt: 5678 })
    const bytes = await fs.readFile(path.join(root, "oxp-desktop.json"), "utf8")
    expect(bytes).not.toMatch(/apiKey|secret|token/i)
  })

  test("migrates v1 singleton settings into stable primary records while keeping the legacy file rollback-compatible", async () => {
    const root = path.join(os.tmpdir(), `openfork-oxp-desktop-${randomUUID()}`)
    roots.push(root)
    await fs.mkdir(root, { recursive: true })
    const tunnelID = `tunnel_${"d".repeat(32)}`
    const legacy = {
      version: 1,
      tunnelID,
      cloudflareHostname: "mcp.example.com",
      cloudflareAutoConnect: true,
      lifecycle: { autoConnect: true, launchAtLogin: true, startHidden: false, closeToTray: true },
      migration: {},
    }
    const file = path.join(root, "oxp-desktop.json")
    await fs.writeFile(file, JSON.stringify(legacy))
    const value = new OxpDesktopConfigStore(root)
    await value.initialize()
    expect(value.get().attachments).toEqual([
      { id: OXP_OPENAI_PRIMARY_ATTACHMENT_ID, kind: "openai", label: "OpenAI", tunnelID, autoConnect: true },
      { id: OXP_CLOUDFLARE_PRIMARY_ATTACHMENT_ID, kind: "cloudflare", label: "Cloudflare", hostname: "mcp.example.com", autoConnect: true },
    ])
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual(legacy)
    const reloaded = new OxpDesktopConfigStore(root)
    await reloaded.initialize()
    expect(reloaded.get().attachments).toEqual(value.get().attachments)
  })

  test("persists multiple same-kind attachments and falls back to the first record when a primary is deleted", async () => {
    const { root, value } = await store()
    const firstOpenAI = await value.createAttachment({
      kind: "openai",
      label: "First OpenAI",
      tunnelID: `tunnel_${"1".repeat(32)}`,
      autoConnect: false,
    })
    const secondOpenAI = await value.createAttachment({
      kind: "openai",
      label: "Second OpenAI",
      tunnelID: `tunnel_${"2".repeat(32)}`,
      autoConnect: true,
    })
    const firstCloudflare = await value.createAttachment({
      kind: "cloudflare",
      label: "First Cloudflare",
      hostname: "first.example.com",
      autoConnect: false,
    })
    const secondCloudflare = await value.createAttachment({
      kind: "cloudflare",
      label: "Second Cloudflare",
      hostname: "second.example.com",
      autoConnect: true,
    })
    expect(value.get().tunnelID).toBe(firstOpenAI.tunnelID)
    expect(value.get().cloudflareHostname).toBe(firstCloudflare.hostname)
    await value.replaceAttachments([
      { ...firstOpenAI, id: OXP_OPENAI_PRIMARY_ATTACHMENT_ID },
      secondOpenAI,
      { ...firstCloudflare, id: OXP_CLOUDFLARE_PRIMARY_ATTACHMENT_ID },
      secondCloudflare,
    ])
    await value.removeAttachment(OXP_OPENAI_PRIMARY_ATTACHMENT_ID)
    await value.removeAttachment(OXP_CLOUDFLARE_PRIMARY_ATTACHMENT_ID)
    expect(value.get().tunnelID).toBe(secondOpenAI.tunnelID)
    expect(value.get().lifecycle.autoConnect).toBe(true)
    expect(value.get().cloudflareHostname).toBe(secondCloudflare.hostname)
    expect(value.get().cloudflareAutoConnect).toBe(true)
    const reloaded = new OxpDesktopConfigStore(root)
    await reloaded.initialize()
    expect(reloaded.get().attachments).toEqual([secondOpenAI, secondCloudflare])
  })

  test("rejects duplicate transport identities and attachment counts above the bound", async () => {
    const { value } = await store()
    const openai = {
      id: `openai-${randomUUID()}`,
      kind: "openai" as const,
      label: "OpenAI",
      tunnelID: `tunnel_${"3".repeat(32)}`,
      autoConnect: false,
    }
    await expect(value.replaceAttachments([openai, { ...openai, id: `openai-${randomUUID()}` }]))
      .rejects.toMatchObject({ code: "OXP_ATTACHMENT_DUPLICATE_TUNNEL_ID" })
    const cloudflare = {
      id: `cloudflare-${randomUUID()}`,
      kind: "cloudflare" as const,
      label: "Cloudflare",
      hostname: "same.example.com",
      autoConnect: false,
    }
    await expect(value.replaceAttachments([cloudflare, { ...cloudflare, id: `cloudflare-${randomUUID()}` }]))
      .rejects.toMatchObject({ code: "OXP_ATTACHMENT_DUPLICATE_HOSTNAME" })
    const tooMany = Array.from({ length: OXP_MAX_ATTACHMENTS + 1 }, () => ({
      id: `openai-${randomUUID()}`,
      kind: "openai" as const,
      label: "OpenAI",
      tunnelID: "",
      autoConnect: false,
    }))
    await expect(value.replaceAttachments(tooMany)).rejects.toMatchObject({ code: "OXP_ATTACHMENTS_LIMIT" })
    expect(value.get().attachments).toEqual([])
  })

  test("serializes concurrent attachment and legacy settings writes without losing records", async () => {
    const { value } = await store()
    await Promise.all([
      value.createAttachment({ kind: "openai", label: "OpenAI", tunnelID: `tunnel_${"4".repeat(32)}`, autoConnect: false }),
      value.createAttachment({ kind: "cloudflare", label: "Cloudflare", hostname: "concurrent.example.com", autoConnect: false }),
      value.setLifecycle({ closeToTray: true }),
      value.setCloudflareAutoConnect(true),
    ])
    expect(value.get().attachments.some((attachment) => attachment.kind === "openai" && attachment.tunnelID === `tunnel_${"4".repeat(32)}`)).toBe(true)
    expect(value.get().attachments.some((attachment) => attachment.kind === "cloudflare" && attachment.hostname === "concurrent.example.com")).toBe(true)
    expect(value.get().attachments.some((attachment) => attachment.kind === "cloudflare" && attachment.autoConnect)).toBe(true)
    expect(value.get().lifecycle.closeToTray).toBe(true)
  })

  test("fails closed on malformed attachment state without rewriting legacy configuration", async () => {
    const root = path.join(os.tmpdir(), `openfork-oxp-desktop-${randomUUID()}`)
    roots.push(root)
    await fs.mkdir(root, { recursive: true })
    const legacyFile = path.join(root, "oxp-desktop.json")
    const legacyBytes = JSON.stringify({ version: 1, tunnelID: `tunnel_${"5".repeat(32)}`, cloudflareHostname: "", cloudflareAutoConnect: false, lifecycle: { autoConnect: false, launchAtLogin: false, startHidden: false, closeToTray: false }, migration: {} })
    await fs.writeFile(legacyFile, legacyBytes)
    await fs.writeFile(path.join(root, "oxp-attachments.json"), "{not-json")
    const value = new OxpDesktopConfigStore(root)
    await expect(value.initialize()).rejects.toThrow()
    expect(await fs.readFile(legacyFile, "utf8")).toBe(legacyBytes)
  })

  test("compensates a persisted attachment mutation when the legacy mirror write fails", async () => {
    const root = path.join(os.tmpdir(), `openfork-oxp-desktop-${randomUUID()}`)
    roots.push(root)
    await fs.mkdir(root, { recursive: true })
    await fs.mkdir(path.join(root, "oxp-desktop.json"))
    const value = new OxpDesktopConfigStore(root)
    await value.initialize()
    await expect(value.setTunnelID(`tunnel_${"6".repeat(32)}`)).rejects.toThrow()
    expect(value.get().attachments).toEqual([])
    const reloaded = new OxpDesktopConfigStore(root)
    await reloaded.initialize()
    expect(reloaded.get().attachments).toEqual([])
  })
})
