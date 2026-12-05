import type { RuntimeLauncher, RuntimeLaunchSpec } from "../../src/types.ts"

/**
 * Test launcher backed by `child_process.spawn` + an IPC channel.
 *
 * Structurally the same contract as the Electron `utilityProcess` launcher, so
 * exercising `spawnRuntime` through this proves the launcher abstraction is real
 * rather than an Electron-only code path with no coverage.
 *
 * `process.execPath` under `bun test` is the Bun binary, so a `.ts` entry and
 * `.ts` `runtimeModule` both resolve without a build step.
 */
export const nodeSpawnLauncher: RuntimeLauncher = (spec: RuntimeLaunchSpec) => {
  const execArgv = spec.execArgv ?? []
  const child = require("node:child_process").spawn(process.execPath, [...execArgv, spec.entry, ...spec.args], {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  }) as {
    pid?: number
    send: (message: unknown) => boolean
    kill: () => boolean
    on: (event: string, listener: (...args: never[]) => void) => void
    removeListener: (event: string, listener: (...args: never[]) => void) => void
    stdout: { on: (event: string, listener: (chunk: Uint8Array) => void) => void } | null
    stderr: { on: (event: string, listener: (chunk: Uint8Array) => void) => void } | null
  }

  // Surface an IPC send failure the same way a dead `utilityProcess` would:
  // a throw at postMessage time, caught by spawnRuntime's error handling.
  const postMessage = (message: unknown) => {
    if (!child.send(message)) {
      throw new Error("runtime IPC channel closed")
    }
  }

  return {
    pid: child.pid,
    postMessage,
    kill: () => {
      child.kill()
    },
    on: ((event: string, listener: (...args: never[]) => void) => {
      child.on(event, listener)
      return child
    }) as never,
    off: ((event: string, listener: (...args: never[]) => void) => {
      child.removeListener(event, listener)
      return child
    }) as never,
    stdout: child.stdout,
    stderr: child.stderr,
  }
}
