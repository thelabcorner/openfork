const ALWAYS_DEBUGGER_OPERATIONS = new Set([
  "snapshot",
  "screenshot",
  "click",
  "type",
  "press",
  "scroll",
  "evaluate",
  "query",
  "react_inspect",
  "profiler_start",
  "profiler_stop",
  "resize",
  "set_appearance",
  "recording_start",
])

const VISUAL_OPERATIONS = new Set(["visual_capture", "visual_diff", "visual_record"])

/**
 * Operations that read or control page content (CDP attach, script injection,
 * or content-script messaging). Chrome refuses these on browser-internal pages
 * and on extension pages owned by another extension, so they require a
 * restricted-target preflight. Purely browser-level operations (status, open,
 * claim, release, navigate, tab lifecycle, appearance, tab mute) are excluded:
 * they remain valid even when the current tab is a privileged page.
 */
const PAGE_CONTENT_OPERATIONS = new Set([
  "snapshot",
  "screenshot",
  "click",
  "type",
  "press",
  "scroll",
  "evaluate",
  "query",
  "react_inspect",
  "profiler_start",
  "profiler_stop",
  "webmcp_list",
  "webmcp_call",
  "observe",
  "recording_start",
  "visual_capture",
  "visual_diff",
  "visual_record",
  "highlight",
  "annotate",
])

export function isPageContentOperation(name: string, input: unknown): boolean {
  if (PAGE_CONTENT_OPERATIONS.has(name)) return true
  if (name === "wait_for") {
    // A URL-only wait is observed through chrome.tabs; a DOM/target wait
    // touches the document and needs the same restricted-target guard.
    if (!input || typeof input !== "object") return false
    const wait = input as { condition?: { type?: string }; target?: unknown }
    return !!wait.target || wait.condition?.type !== "url"
  }
  return false
}

const needsLiveElementResolution = (value: unknown): boolean => {
  if (!value || typeof value !== "object") return false
  const target = value as Record<string, unknown>
  // Snapshot refs must be checked against the current CDP frame loader and
  // live DOM before use; persisted coordinates alone are not sufficient.
  if (typeof target.ref === "string" && typeof target.snapshotVersion === "number") return true
  if (typeof target.x === "number" && typeof target.y === "number") return false
  return typeof target.type === "string"
}

/**
 * Keep Chrome's debugger attachment lazy. SnapEye itself runs through the
 * isolated content world and needs no CDP, but OpenCode-native element targets
 * (snapshot refs / locators / coordinates) are canonicalized with the shared
 * Runtime.evaluate resolver before SnapEye starts.
 */
export function operationNeedsDebugger(name: string, input: unknown): boolean {
  if (ALWAYS_DEBUGGER_OPERATIONS.has(name)) return true
  if (name === "observe") return !!input && typeof input === "object" &&
    (input as { action?: unknown }).action === "start"
  if (name === "wait_for") {
    if (!input || typeof input !== "object") return false
    const wait = input as { condition?: { type?: string }; target?: unknown }
    // The Chrome tabs API can observe a URL without attaching a debugger.
    // Every DOM condition and target-state wait uses a bounded CDP evaluation.
    return !!wait.target || wait.condition?.type !== "url"
  }
  if (!input || typeof input !== "object") return false
  if (name === "highlight") return needsLiveElementResolution((input as { target?: unknown }).target)
  if (name === "annotate") {
    const targets = (input as { targets?: Array<{ target?: unknown }> }).targets
    return Array.isArray(targets) && targets.some((item) => needsLiveElementResolution(item.target))
  }
  if (!VISUAL_OPERATIONS.has(name)) return false
  const target = (input as { target?: unknown }).target
  return !!target && typeof target === "object" && (target as { kind?: unknown }).kind === "element"
}
