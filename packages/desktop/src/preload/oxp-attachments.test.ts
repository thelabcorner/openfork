import { expect, test } from "bun:test"

test("maps the frozen attachment methods and preserves legacy wrappers", async () => {
  const source = await Bun.file(new URL("./index.ts", import.meta.url)).text()
  expect(source).toContain('saveAttachment: (input) => ipcRenderer.invoke("oxp-save-attachment", input)')
  expect(source).toContain('clearAttachmentSecret: (attachmentID) => ipcRenderer.invoke("oxp-clear-attachment-secret", attachmentID)')
  expect(source).toContain('deleteAttachment: (attachmentID) => ipcRenderer.invoke("oxp-delete-attachment", attachmentID)')
  expect(source).toContain('connectAttachment: (attachmentID) => ipcRenderer.invoke("oxp-connect-attachment", attachmentID)')
  expect(source).toContain('disconnectAttachment: (attachmentID) => ipcRenderer.invoke("oxp-disconnect-attachment", attachmentID)')
  expect(source).toContain('setTunnelID: (value) => ipcRenderer.invoke("oxp-set-tunnel-id", value)')
  expect(source).toContain('setCloudflareHostname: (value) => ipcRenderer.invoke("oxp-set-cloudflare-hostname", value)')
  expect(source).toContain('connectCloudflare: () => ipcRenderer.invoke("oxp-connect-cloudflare")')
})
