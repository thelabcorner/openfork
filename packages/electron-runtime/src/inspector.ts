/**
 * Node inspector helpers for the runtime child.
 *
 * Extracted verbatim in behavior from
 * `packages/desktop/src/main/sidecar-inspector.ts`: the inspector binds an
 * OS-assigned loopback port and is therefore never enabled in a packaged build.
 */
export function runtimeInspectorExecArgv(enabled: boolean): string[] {
  return enabled ? ["--inspect=127.0.0.1:0"] : []
}

export function runtimeInspectorURL(stderrLine: string): string | undefined {
  return stderrLine.match(/Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/)?.[1]
}
