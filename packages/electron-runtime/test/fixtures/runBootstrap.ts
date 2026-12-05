/**
 * Child runner used as `SpawnRuntimeOptions.entry`.
 *
 * Installs a `process.parentPort` shim over the IPC channel, then loads the
 * package's real `src/bootstrap.ts`, so the tests drive the production child
 * entry rather than a reimplementation of it.
 *
 * There is no request/event handler here on purpose: under canonical §22, ACP
 * stdio in Electron main owns conversation/session/permission/event semantics,
 * so this package deliberately has no proprietary control plane to exercise.
 */
export {}

const shim = process as unknown as { parentPort?: unknown }
shim.parentPort = {
  postMessage: (message: unknown) => {
    process.send?.(message as never)
  },
  on: (_event: string, listener: (event: { data: unknown }) => void) => {
    process.on("message", (data: unknown) => listener({ data }))
  },
}

await import("../../src/bootstrap.ts")