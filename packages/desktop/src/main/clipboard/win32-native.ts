import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * Raw native port exported by `packages/desktop/native/clipboard`.
 *
 * The addon performs the actual Win32 ownership window. This module only loads
 * it lazily and validates its shape; it never touches the clipboard itself.
 */

export interface WindowsClipboardIdentity {
  readonly ok: boolean
  readonly userSID?: string
  readonly sessionId?: string
  readonly error?: string
}

export interface WindowsClipboardNativeReadiness {
  readonly ready: boolean
  readonly read: boolean
  readonly write: boolean
}

export type WindowsClipboardNativeReadResult =
  | { readonly status: "text"; readonly text: string; readonly byteCount: number; readonly revision: string }
  | { readonly status: "empty" }
  | { readonly status: "non-text" }
  | { readonly status: "oversized"; readonly byteCount: number }
  | { readonly status: "busy" }
  | { readonly status: "unavailable"; readonly win32Error?: number }

export type WindowsClipboardNativeReplaceResult =
  | { readonly status: "committed"; readonly revision: string }
  | { readonly status: "partial" }
  | { readonly status: "changed"; readonly revision: string }
  | { readonly status: "busy" }
  | { readonly status: "rich-overwrite-required"; readonly revision: string }
  | { readonly status: "non-text" }
  | { readonly status: "unavailable"; readonly win32Error?: number }
  | { readonly status: "failed-before-commit" }

export interface WindowsClipboardNativeWriteInput {
  readonly text: string
  readonly expectedRevision: string | null
  readonly allowRichOverwrite: boolean
  readonly operationID: string
}

export interface WindowsClipboardNativePort {
  readonly buildInfo?: () => { readonly addon?: string; readonly revisionProtocol?: number }
  /**
   * Lifecycle probe for the hidden owner HWND. Creating this window is safe and
   * does not open or read the clipboard.
   */
  readonly ownerWindow?: () => { readonly ready: boolean; readonly kind?: string; readonly win32Error?: number }
  readonly identity: () => WindowsClipboardIdentity
  readonly readiness: () => WindowsClipboardNativeReadiness
  /** Opaque sequence only, observed after write approval. Never reads text. */
  readonly currentRevision: () => string | null
  readonly readText: (maxBytes: number) => WindowsClipboardNativeReadResult
  readonly replaceText: (input: WindowsClipboardNativeWriteInput) => WindowsClipboardNativeReplaceResult
}

export interface WindowsClipboardNativeLoadOptions {
  /** Explicit addon path. Useful for tests, packaging checks and dev builds. */
  readonly modulePath?: string
  /** Injection seam. Defaults to createRequire(import.meta.url). */
  readonly requireModule?: (id: string) => unknown
}

const here = dirname(fileURLToPath(import.meta.url))

const resourcesPath = () =>
  (process as NodeJS.Process & { readonly resourcesPath?: string }).resourcesPath

/**
 * Candidate locations, most-specific first. Matching electron-builder's
 * `native/` extraResources mapping keeps dev and installed paths identical
 * apart from the resources prefix.
 */
export const windowsClipboardNativeCandidates = (
  options?: WindowsClipboardNativeLoadOptions,
): readonly string[] => {
  const resources = resourcesPath()
  const candidates = [
    options?.modulePath,
    process.env.OPENFORK_CLIPBOARD_NATIVE,
    resources ? join(resources, "native", "clipboard", "build", "Release", "clipboard_win32.node") : undefined,
    resources ? join(resources, "native", "build", "Release", "clipboard_win32.node") : undefined,
    resources ? join(resources, "native", "clipboard_win32.node") : undefined,
    // Source tree: packages/desktop/src/main/clipboard -> packages/desktop/native
    join(here, "..", "..", "..", "native", "clipboard", "build", "Release", "clipboard_win32.node"),
    // Bundled main: packages/desktop/out/main -> packages/desktop/native
    join(here, "..", "..", "native", "clipboard", "build", "Release", "clipboard_win32.node"),
  ]
  return [...new Set(candidates.filter((value): value is string => typeof value === "string" && value.length > 0))]
}

const isFunction = (value: unknown): value is (...args: never[]) => unknown => typeof value === "function"

const validateNativePort = (value: unknown, source: string): WindowsClipboardNativePort => {
  if (typeof value !== "object" || value === null) {
    throw new Error(`Windows clipboard native addon at ${source} did not export an object`)
  }
  const candidate = value as Record<string, unknown>
  for (const name of ["identity", "readiness", "currentRevision", "readText", "replaceText"] as const) {
    if (!isFunction(candidate[name])) {
      throw new Error(`Windows clipboard native addon at ${source} is missing ${name}()`)
    }
  }
  return candidate as unknown as WindowsClipboardNativePort
}

/**
 * Loads the real Win32 addon. This is intentionally a cold, explicit call:
 * importing this module never loads native code or opens the clipboard.
 *
 * The addon is only ever reached through the authenticated backend in
 * `win32-backend.ts`, which verifies the caller's binding against the addon's
 * current OS user/session before any read or replacement.
 */
export const loadWindowsClipboardNative = (
  options?: WindowsClipboardNativeLoadOptions,
): WindowsClipboardNativePort => {
  const requireModule = options?.requireModule ?? createRequire(import.meta.url)
  const candidates = windowsClipboardNativeCandidates(options)
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    return validateNativePort(requireModule(candidate), candidate)
  }
  throw new Error(
    `Windows clipboard native addon not found. Checked: ${candidates.join(", ") || "(no candidates)"}. ` +
      "Build it with `node packages/desktop/native/clipboard/build.mjs`.",
  )
}
