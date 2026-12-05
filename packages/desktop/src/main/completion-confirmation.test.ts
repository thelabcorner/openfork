import { describe, expect, test } from "bun:test"
import { makeNativeCompletionConfirmation, type LocalCompletionTarget } from "./completion-confirmation"
import { parseCompletionIntent, type CompletionIntent, type CompletionControlClient } from "./completion-control-contract"
import { parseSidecarCommand, isSidecarMessage, type SidecarCommand } from "./sidecar-protocol"
import { createCompletionControlClient } from "./completion-control-client"

const ticket = "d59da5cb-c2c4-40f8-9bc8-9ad9baab7515"
const now = 1000
const intent: CompletionIntent = { action: "grant", workerSessionID: "ses_fixture", supervisionID: "csm_fixture",
  epoch: 1, expectedRevision: 2, rootMessageID: "msg_fixture",
  acceptanceCriteria: ["Report the actual verification result"], allowOneCorrection: false }
const url = "http://127.0.0.1:4096"
function fixture() {
  const calls: string[] = []
  const client: CompletionControlClient = {
    async prepare(value) { calls.push("prepare"); expect(value).toEqual(intent); return {
      ticket, detail: "Exact canonical task from sidecar", expiresAt: now + 60_000, action: value.action,
    } },
    async commit(value) { calls.push("commit"); expect(value).toBe(ticket); return { workerSessionID: intent.workerSessionID, revision: 3 } },
    async cancel(value) { calls.push("cancel"); expect(value).toBe(ticket) },
  }
  return { calls, client }
}

describe("private desktop completion confirmation", () => {
  test("queue accepts only draft intent and returns the new root after native confirmation", async () => {
    const queue: CompletionIntent = { action: "queue", workerSessionID: "ses_fixture",
      supervisionID: "csm_fixture", epoch: 1, expectedRevision: 2,
      task: "Report a verified result.", acceptanceCriteria: ["Actual result"], allowOneCorrection: false }
    expect(parseCompletionIntent(queue)).toEqual(queue)
    for (const extra of [{ rootMessageID: "msg_forged" }, { approved: true }, { digest: "x" }, { ticket }])
      expect(parseCompletionIntent({ ...queue, ...extra })).toBeUndefined()
    expect(parseCompletionIntent({ ...queue, task: "/command" })).toBeUndefined()
    const f = fixture()
    let approve = false
    f.client.prepare = async value => {
      expect(value).toEqual(queue)
      f.calls.push("prepare")
      return { ticket, detail: "Exact staged task", expiresAt: now + 60_000, action: "queue" }
    }
    f.client.commit = async value => {
      expect(value).toBe(ticket)
      f.calls.push("commit")
      return { workerSessionID: queue.workerSessionID, revision: 3, queuedRootMessageID: "msg_new" }
    }
    const confirm = makeNativeCompletionConfirmation({ localTarget: () => ({ url, client: f.client }), now: () => now,
      confirm: async () => approve })
    expect(await confirm(url, queue, () => true)).toEqual({ state: "cancelled" })
    expect(f.calls).toEqual(["prepare", "cancel"])
    approve = true
    expect(await confirm(url, queue, () => true)).toEqual({ state: "applied", revision: 3, queuedRootMessageID: "msg_new" })
    f.client.commit = async () => { f.calls.push("commit"); return { workerSessionID: queue.workerSessionID, revision: 3 } }
    await expect(confirm(url, queue, () => true)).rejects.toThrow()
    expect(f.calls).toEqual(["prepare", "cancel", "prepare", "commit", "prepare", "commit"])
  })
  test("renderer cannot submit an approval flag, arbitrary objective or private ticket", () => {
    expect(parseCompletionIntent(intent)).toEqual(intent)
    for (const extra of [{ confirmed: true }, { objective: "Different task" }, { ticket }, { digest: "abc" }])
      expect(parseCompletionIntent({ ...intent, ...extra })).toBeUndefined()
    expect(parseCompletionIntent({ ...intent, allowOneCorrection: undefined })).toBeUndefined()
    expect(parseCompletionIntent({ ...intent, acceptanceCriteria: ["\u202eunsafe"] })).toBeUndefined()
    expect(parseSidecarCommand({ type: "oxp-request", id: 1, request: { action: "completion-control", intent } })).toBeUndefined()
    expect(parseSidecarCommand({ type: "completion-control", id: 1, request: { action: "prepare", intent } })).toEqual({
      type: "completion-control", id: 1, request: { action: "prepare", intent },
    })
    expect(parseSidecarCommand({ type: "completion-control", id: 1, request: { action: "commit", ticket, approved: true } })).toBeUndefined()
    expect(parseSidecarCommand({ type: "completion-control", id: 1, request: { action: "commit", ticket: "bad" } })).toBeUndefined()
    expect(isSidecarMessage({ type: "completion-control-response", id: 1, ok: true, result: { token: ticket } })).toBe(false)
  })
  test("a real positive confirmation callback commits only the prepared ticket", async () => {
    const f = fixture()
    const confirm = makeNativeCompletionConfirmation({ localTarget: () => ({ url, client: f.client }), now: () => now,
      confirm: async (received, detail) => { expect(received).toEqual(intent); expect(detail).toBe("Exact canonical task from sidecar"); f.calls.push("confirm"); return true },
    })
    expect(await confirm(url, intent, () => true)).toEqual({ state: "applied", revision: 3 })
    expect(f.calls).toEqual(["prepare", "confirm", "commit"])
  })
  test("cancel, remote, untrusted sender and expired approval cannot commit", async () => {
    const f = fixture()
    let time = now
    let approve = false
    const confirm = makeNativeCompletionConfirmation({ localTarget: () => ({ url, client: f.client }), now: () => time,
      confirm: async () => { if (approve) time += 60_001; return approve },
    })
    await expect(confirm("https://remote.example", intent, () => true)).rejects.toThrow()
    await expect(confirm(url, intent, () => false)).rejects.toThrow()
    expect(f.calls).toEqual([])
    expect(await confirm(url, intent, () => true)).toEqual({ state: "cancelled" })
    approve = true
    expect(await confirm(url, intent, () => true)).toEqual({ state: "cancelled" })
    expect(f.calls).toEqual(["prepare", "cancel", "prepare", "cancel"])
  })
  test("a replacement runtime or navigated sender during the modal cannot receive a commit", async () => {
    const f = fixture()
    const replacement = fixture()
    let target: LocalCompletionTarget = { url, client: f.client }
    let trusted = true
    const confirm = makeNativeCompletionConfirmation({ localTarget: () => target, now: () => now,
      confirm: async () => { target = { url, client: replacement.client }; trusted = false; return true },
    })
    expect(await confirm(url, intent, () => trusted)).toEqual({ state: "cancelled" })
    expect(f.calls).toEqual(["prepare", "cancel"])
    expect(replacement.calls).toEqual([])
  })
  test("one modal at a time, no retry or cancel after an uncertain commit", async () => {
    const f = fixture()
    let release!: (v: boolean) => void
    const modal = new Promise<boolean>(resolve => { release = resolve })
    f.client.commit = async () => { f.calls.push("commit"); throw new Error("lost acknowledgment") }
    const confirm = makeNativeCompletionConfirmation({ localTarget: () => ({ url, client: f.client }), now: () => now,
      confirm: () => modal })
    const first = confirm(url, intent, () => true)
    await expect(confirm(url, intent, () => true)).rejects.toThrow()
    release(true)
    await expect(first).rejects.toThrow("lost acknowledgment")
    expect(f.calls).toEqual(["prepare", "commit"])
  })
  test("private child channel correlates responses, rejects overlapping calls and never dispatches HTTP", async () => {
    let deliver!: (v: unknown) => void
    let stop!: () => void
    const sent: SidecarCommand[] = []
    const exit = new Promise<void>(resolve => { stop = resolve })
    const client = createCompletionControlClient({ send: v => sent.push(v),
      listen: fn => { deliver = fn; return () => {} }, exit })
    const result = client.prepare(intent)
    await expect(client.prepare(intent)).rejects.toThrow("busy")
    expect(sent).toEqual([{ type: "completion-control", id: 1, request: { action: "prepare", intent } }])
    deliver({ type: "completion-control-response", id: 999, ok: true, result: { ticket, action: "grant", detail: "wrong", expiresAt: 61000 } })
    deliver({ type: "completion-control-response", id: 1, ok: true, result: { ticket, action: "grant", detail: "right", expiresAt: 61000 } })
    expect((await result).detail).toBe("right")
    const commit = client.commit(ticket)
    expect(sent[1]).toEqual({ type: "completion-control", id: 2, request: { action: "commit", ticket } })
    stop()
    await expect(commit).rejects.toThrow("outcome unknown")
    expect(sent).toHaveLength(2)
  })
})
