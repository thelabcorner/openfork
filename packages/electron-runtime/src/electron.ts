/**
 * Electron binding for `@openfork/electron-runtime`.
 *
 * `./` is the portable, Electron-free core. `./electron` adds the one piece that
 * genuinely requires Electron: spawning the runtime as a `utilityProcess`.
 *
 * `electron` is imported through a non-literal specifier on purpose. This
 * package's typecheck must not require Electron's types to be installed, and the
 * core entry stays importable from a build script or a plain Node test.
 */
import { spawnRuntime as spawnRuntimeCore } from "./runtime.ts"
import type {
  RuntimeHandle,
  RuntimeLauncher,
  RuntimeLaunchSpec,
  RuntimeProcess,
  SpawnRuntimeOptions,
} from "./types.ts"

export * from "./index.ts"
export { spawnRuntime } from "./runtime.ts"
export { stopRuntime } from "./runtime.ts"

type UtilityProcessLike = {
  pid: number
  postMessage: (message: unknown) => void
  kill: () => void
  on: (event: string, listener: (...args: never[]) => void) => unknown
  off: (event: string, listener: (...args: never[]) => void) => unknown
  stdout: { on: (event: string, listener: (chunk: Uint8Array) => void) => unknown } | null
  stderr: { on: (event: string, listener: (chunk: Uint8Array) => void) => unknown } | null
}

type ElectronModule = {
  utilityProcess: { fork: (path: string, args: string[], options: Record<string, unknown>) => UtilityProcessLike }
  app: {
    isPackaged: boolean
    on: (event: string, listener: (...args: never[]) => void) => unknown
    off: (event: string, listener: (...args: never[]) => void) => unknown
  }
}

async function loadElectron(): Promise<ElectronModule> {
  const specifier = "electron"
  try {
    return (await import(/* @vite-ignore */ specifier)) as unknown as ElectronModule
  } catch (error) {
    throw new Error(
      "@openfork/electron-runtime/electron requires the Electron runtime; import from '@openfork/electron-runtime' in non-Electron hosts",
      { cause: error },
    )
  }
}

/**
 * `utilityProcess` launcher for an embedded runtime.
 *
 * Extracted from `packages/desktop/src/main/server.ts`: the service name, piped
 * stdio, and the `child-process-gone` bridge all preserve the behavior OpenFork
 * Desktop already relies on. `child-process-gone` is forwarded as a diagnostic
 * because Electron can tear a utility process down without an `exit` event, and a
 * silent teardown is the hardest kind of crash to diagnose.
 */
export function createElectronLauncher(): RuntimeLauncher {
  return async (spec: RuntimeLaunchSpec): Promise<RuntimeProcess> => {
    const electron = await loadElectron()
    const child = electron.utilityProcess.fork(spec.entry, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      serviceName: spec.serviceName,
      stdio: "pipe",
      ...(spec.execArgv?.length ? { execArgv: spec.execArgv } : {}),
    })

    const onGone = (_event: unknown, details: unknown) => {
      const detail = details as { type?: string; name?: string; reason?: string; exitCode?: number }
      if (detail?.type !== "Utility" || detail?.name !== spec.serviceName) return
      spec.onDiagnostic?.(
        `utility process gone reason=${detail.reason} exitCode=${detail.exitCode} service=${detail.name}`,
      )
    }
    electron.app.on("child-process-gone", onGone)
    const detach = () => {
      try {
        electron.app.off("child-process-gone", onGone)
      } catch {}
    }
    child.on("exit", ((code: number) => {
      detach()
      return code
    }) as never)

    return {
      pid: child.pid,
      postMessage: (message) => child.postMessage(message),
      kill: () => child.kill(),
      on: ((event: string, listener: (...args: never[]) => void) => child.on(event, listener)) as RuntimeProcess["on"],
      off: ((event: string, listener: (...args: never[]) => void) => child.off(event, listener)) as RuntimeProcess["off"],
      stdout: child.stdout as RuntimeProcess["stdout"],
      stderr: child.stderr as RuntimeProcess["stderr"],
    }
  }
}

/**
 * Spawn an embedded runtime as an Electron utility process.
 *
 * Identical to the core `spawnRuntime` except that the launcher is supplied for
 * you. This is the entry point an Electron main process (OpenFork Desktop or
 * PresGen Desktop) should use.
 */
export async function spawnElectronRuntime(
  options: Omit<SpawnRuntimeOptions, "launcher"> & { launcher?: RuntimeLauncher },
): Promise<RuntimeHandle> {
  return spawnRuntimeCore({ ...options, launcher: options.launcher ?? createElectronLauncher() })
}

/**
 * `true` when this process is an Electron main process. Lets a host fail fast
 * with a clear message instead of an opaque `utilityProcess` error.
 */
export async function isElectronMain(): Promise<boolean> {
  try {
    const electron = await loadElectron()
    return typeof electron.utilityProcess?.fork === "function"
  } catch {
    return false
  }
}
