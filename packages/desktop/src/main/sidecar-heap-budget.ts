import { totalmem } from "node:os"

/**
 * Opt-in heap experiment for Electron's NodeService utility process.
 *
 * Electron 42 does NOT apply a bare --max-old-space-size argument to this
 * utility isolate, but our isolated utility-process probe verifies the
 * --js-flags=--max-old-space-size=N transport for lower limits. A request
 * above 4096 MiB was clamped to 4096 MiB in the actual Electron 42 probe.
 * This opt-in is for controlled diagnostics, not an OOM fix.
 */
export const SIDECAR_HEAP_OVERRIDE_ENV = "OPENFORK_SIDECAR_OLD_SPACE_MIB"
const MIN_OLD_SPACE_MIB = 1_024
const MAX_OLD_SPACE_MIB = 4_096

export function planSidecarHeapOverride(
  input: string | undefined,
  physicalMemoryBytes: number = totalmem(),
  constrainedMemoryBytes: number = process.constrainedMemory?.() ?? 0,
): { readonly execArgv: readonly string[]; readonly requestedMiB: number | null; readonly error: string | null } {
  if (input === undefined || input === "") return { execArgv: [], requestedMiB: null, error: null }
  // Never return untrusted raw input in an error/log or inject it into a flag.
  if (!/^[0-9]{4,5}$/.test(input)) {
    return { execArgv: [], requestedMiB: null, error: "requires a decimal integer in MiB" }
  }
  const requestedMiB = Number(input)
  if (!Number.isSafeInteger(requestedMiB) ||
      requestedMiB < MIN_OLD_SPACE_MIB ||
      requestedMiB > MAX_OLD_SPACE_MIB) {
    return { execArgv: [], requestedMiB: null, error: "requested heap override is outside 1024–4096 MiB" }
  }
  // A job-object/container cgroup constraint can be much smaller than the
  // machine's RAM. A zero/unknown constraint must not be interpreted as 0 RAM.
  const memoryCeilingBytes = Number.isFinite(constrainedMemoryBytes) && constrainedMemoryBytes > 0
    ? Math.min(physicalMemoryBytes, constrainedMemoryBytes)
    : physicalMemoryBytes
  const availableBudgetMiB = Math.floor(memoryCeilingBytes / 1024 / 1024)
  if (!Number.isSafeInteger(availableBudgetMiB) || availableBudgetMiB <= 0 ||
      requestedMiB > Math.floor(availableBudgetMiB / 2)) {
    return { execArgv: [], requestedMiB: null, error: "requested heap override exceeds half of process memory ceiling" }
  }
  return {
    execArgv: [`--js-flags=--max-old-space-size=${requestedMiB}`],
    requestedMiB,
    error: null,
  }
}
