import { expect, test } from "bun:test"
import { Database as Native } from "bun:sqlite"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SqliteScanProcessClient } from "../../src/database/sqlite-scan-process"

test("cancellation before IPC dispatch cannot resurrect an abandoned scan or poison its successor", async () => {
  const dir = await mkdtemp(join(tmpdir(), "openfork-scan-dispatch-cancel-"))
  const filename = join(dir, "probe.sqlite")
  const seed = new Native(filename)
  seed.exec("CREATE TABLE proof(v INTEGER NOT NULL); INSERT INTO proof VALUES (67)")
  seed.close()
  const client = new SqliteScanProcessClient({ filename, readonly: true, permitLane: "scan", queryTimeoutMs: 5000 })
  const query = (text: string) => client.request<Array<{ v: number }>>({ kind: "query", query: text, params: [], arrays: false, safeIntegers: false })
  try {
    await client.ready
    // Even a warm start yields at the readiness await, before registering an
    // IPC job. Cancellation must own this phase, not just jobs in the map.
    const abandoned = query("SELECT 1 AS v").then(value => ({ value }), error => ({ error }))
    client.cancelActive()
    const outcome = await abandoned
    expect(outcome).toMatchObject({ error: { code: "SQLITE_SCAN_CANCELLED" } })
    expect(client.activitySnapshot()).toContain("processPending=0")
    // The replacement is cold; cancel before its startup ACK as well. Start
    // the next statement immediately, as the released Effect permit permits.
    const restarting = query("SELECT 2 AS v").then(value => ({ value }), error => ({ error }))
    client.cancelActive()
    const successor = query("SELECT v FROM proof")
    expect(await restarting).toMatchObject({ error: { code: "SQLITE_SCAN_CANCELLED" } })
    expect(await successor).toEqual([{ v: 67 }])
    expect(client.activitySnapshot()).toContain("processPending=0")
  } finally {
    await client.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 70 })
  }
}, 20000)