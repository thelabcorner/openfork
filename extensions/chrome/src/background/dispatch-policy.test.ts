import { describe, expect, test } from "bun:test"
import { isPageContentOperation, operationNeedsDebugger } from "./dispatch-policy"

describe("Chrome debugger attachment policy", () => {
  test("ordinary SnapEye document/CSS operations remain debugger-free", () => {
    expect(operationNeedsDebugger("visual_capture", { target: { kind: "document" } })).toBe(false)
    expect(operationNeedsDebugger("visual_diff", { target: { kind: "css", selector: "#app" } })).toBe(false)
    expect(operationNeedsDebugger("visual_record", {})).toBe(false)
  })

  test("OpenCode-native element targets attach CDP before canonicalization", () => {
    for (const name of ["visual_capture", "visual_diff", "visual_record"]) {
      expect(
        operationNeedsDebugger(name, { target: { kind: "element", target: { ref: "e1", snapshotVersion: 2 } } }),
      ).toBe(true)
    }
  })

  test("existing CDP operations retain their attachment requirement", () => {
    for (const name of [
      "snapshot",
      "screenshot",
      "click",
      "type",
      "press",
      "scroll",
      "evaluate",
      "resize",
      "set_appearance",
    ]) {
      expect(operationNeedsDebugger(name, {})).toBe(true)
    }
    // WebMCP is a native page API: chrome.scripting MAIN world executes it
    // without attaching chrome.debugger (and without Chrome\'s infobar).
    expect(operationNeedsDebugger("webmcp_list", {})).toBe(false)
    expect(operationNeedsDebugger("webmcp_call", {})).toBe(false)
    expect(operationNeedsDebugger("status", {})).toBe(false)
    expect(operationNeedsDebugger("wait_for", { condition: { type: "url", pattern: "/done" } })).toBe(false)
    expect(operationNeedsDebugger("observe", { action: "start", kind: "network" })).toBe(true)
    expect(operationNeedsDebugger("observe", { action: "status" })).toBe(false)
    expect(operationNeedsDebugger("observe", { action: "stop" })).toBe(false)
    expect(operationNeedsDebugger("wait_for", { condition: { type: "selector", selector: { type: "css", value: "#done" } } })).toBe(true)
    expect(operationNeedsDebugger("wait_for", { condition: { type: "url", pattern: "/done" }, target: { ref: "e1", snapshotVersion: 1 } })).toBe(true)
    // Query must resolve every canonical Locator kind, not just CSS. Its
    // shared DOM matcher runs through the Chrome CDP Runtime.evaluate path.
    expect(operationNeedsDebugger("query", {})).toBe(true)
  })
  test("highlight/annotate attach when locators or refs require live CDP validation", () => {
    const locator = { type: "css", value: "#submit" }
    const ref = { ref: "e1", snapshotVersion: 4 }
    const coords = { x: 10, y: 20 }
    expect(operationNeedsDebugger("highlight", { target: locator })).toBe(true)
    expect(operationNeedsDebugger("highlight", { target: ref })).toBe(true)
    expect(operationNeedsDebugger("highlight", { target: coords })).toBe(false)
    expect(operationNeedsDebugger("annotate", { targets: [{ target: ref }, { target: locator }] })).toBe(true)
    expect(operationNeedsDebugger("annotate", { targets: [{ target: coords }] })).toBe(false)
  })
})

describe("restricted page preflight coverage", () => {
  test("every page-content operation is guarded", () => {
    for (const name of [
      "snapshot", "screenshot", "click", "type", "press", "scroll", "evaluate",
      "query", "react_inspect", "profiler_start", "profiler_stop", "webmcp_list",
      "webmcp_call", "observe", "recording_start", "visual_capture", "visual_diff",
      "visual_record", "highlight", "annotate",
    ]) {
      expect(isPageContentOperation(name, {})).toBe(true)
    }
    expect(isPageContentOperation("wait_for", { condition: { type: "selector" } })).toBe(true)
    expect(isPageContentOperation("wait_for", { target: { x: 1, y: 2 } })).toBe(true)
  })

  test("browser-level operations remain valid on restricted pages", () => {
    for (const name of [
      "status", "open", "claim", "release", "navigate", "set_tab_owner", "close",
      "resize", "set_appearance", "refresh", "duplicate", "set_muted",
      "open_devtools", "hard_reload", "clear_cookies", "clear_cache",
      "extensions_list", "extension_set_enabled",
    ]) {
      expect(isPageContentOperation(name, {})).toBe(false)
    }
    expect(isPageContentOperation("wait_for", { condition: { type: "url", pattern: "/done" } })).toBe(false)
  })
})
