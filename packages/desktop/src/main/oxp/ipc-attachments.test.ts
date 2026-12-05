import { expect, mock, test } from "bun:test"

const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>()

mock.module("electron", () => ({
  app: {
    isPackaged: false,
    getVersion: () => "test",
    getPath: () => ".",
  },
  shell: { showItemInFolder: () => undefined },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (value: string) => Buffer.from(value),
    decryptStringAsync: async (value: Buffer) => ({ result: value.toString("utf8"), shouldReEncrypt: false }),
  },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) => {
      handlers.set(channel, handler)
    },
  },
}))

const { registerOxpIpc } = await import("./ipc")

function harness(trusted = true) {
  const calls: Array<[string, ...unknown[]]> = []
  const controller = new Proxy(
    {},
    {
      get: (_target, property) => {
        if (property === "subscribe") return () => () => undefined
        return (...args: unknown[]) => {
          calls.push([String(property), ...args])
          return Promise.resolve({ version: 2 })
        }
      },
    },
  )
  const event = {
    sender: {
      id: 1,
      isDestroyed: () => false,
      send: () => undefined,
      once: () => undefined,
    },
  }
  registerOxpIpc(controller as never, { isTrusted: () => trusted } as never)
  return { calls, invoke: (channel: string, ...args: unknown[]) => handlers.get(channel)!(event, ...args) }
}

test("validates and normalizes OpenAI and Cloudflare attachment saves", async () => {
  const { calls, invoke } = harness()
  const tunnelID = `tunnel_${"b".repeat(32)}`
  await invoke("oxp-save-attachment", { kind: "openai", label: "  Work  ", autoConnect: true, tunnelID })
  await invoke("oxp-save-attachment", {
    id: "cloudflare-primary",
    kind: "cloudflare",
    label: "Backup",
    autoConnect: false,
    hostname: " MCP.Example.COM ",
    tunnelToken: " token-value ",
  })
  expect(calls).toEqual([
    ["saveAttachment", { kind: "openai", label: "Work", autoConnect: true, tunnelID }],
    [
      "saveAttachment",
      {
        id: "cloudflare-primary",
        kind: "cloudflare",
        label: "Backup",
        autoConnect: false,
        hostname: "mcp.example.com",
        tunnelToken: "token-value",
      },
    ],
  ])
})

test("rejects malformed, cross-kind, oversized, and untrusted attachment input", async () => {
  const { calls, invoke } = harness()
  await expect(
    invoke("oxp-save-attachment", {
      kind: "openai",
      label: "Work",
      autoConnect: true,
      tunnelID: `tunnel_${"c".repeat(32)}`,
      hostname: "mcp.example.com",
    }),
  ).rejects.toThrow("Invalid OpenAI Exchange input.")
  await expect(
    invoke("oxp-save-attachment", {
      kind: "openai",
      label: "x".repeat(81),
      autoConnect: true,
      tunnelID: `tunnel_${"c".repeat(32)}`,
    }),
  ).rejects.toThrow("Invalid OpenAI Exchange input.")
  await expect(
    invoke("oxp-save-attachment", { kind: "openai", label: "Work", autoConnect: true, tunnelID: "bad" }),
  ).rejects.toThrow("Invalid OpenAI Exchange input.")
  expect(calls).toEqual([])

  const untrusted = harness(false)
  await expect(untrusted.invoke("oxp-delete-attachment", "openai-primary")).rejects.toThrow()
  expect(untrusted.calls).toEqual([])
})

test("dispatches attachment lifecycle methods with validated stable IDs", async () => {
  const { calls, invoke } = harness()
  await invoke("oxp-clear-attachment-secret", "cloudflare-primary")
  await invoke("oxp-delete-attachment", "openai-primary")
  await invoke("oxp-connect-attachment", "openai-primary")
  await invoke("oxp-disconnect-attachment", "cloudflare-primary")
  await expect(invoke("oxp-connect-attachment", "../openai-primary")).rejects.toThrow("Invalid OpenAI Exchange input.")
  expect(calls).toEqual([
    ["clearAttachmentSecret", "cloudflare-primary"],
    ["deleteAttachment", "openai-primary"],
    ["connectAttachment", "openai-primary"],
    ["disconnectAttachment", "cloudflare-primary"],
  ])
})
