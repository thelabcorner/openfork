import { spawn } from "node:child_process"
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"

if (process.argv.includes("--sleeper")) {
  setInterval(() => undefined, 1_000)
} else {
  const arg = (name: string) => {
    const at = process.argv.indexOf(name)
    return at >= 0 ? process.argv[at + 1] : undefined
  }
  const mode = process.env.OXP_FAKE_MODE ?? "connected"
  const healthFile = arg("--health-file")
  const launchFile = process.env.OXP_FAKE_LAUNCH_FILE
  const childPidFile = process.env.OXP_FAKE_CHILD_PID_FILE

  let launchIndex = 1
  if (launchFile) {
    try {
      launchIndex = readFileSync(launchFile, "utf8").trim().split(/\s+/).filter(Boolean).length + 1
    } catch {}
    appendFileSync(launchFile, `${process.pid}\n`)
  }
  const effectiveMode = mode === "exit-once" && launchIndex > 1 ? "connected" : mode === "exit-once" ? "exit" : mode

  if (childPidFile) {
    const child = spawn(process.execPath, [import.meta.path, "--sleeper"], {
      windowsHide: true,
      stdio: "ignore",
    })
    if (!child.pid) throw new Error("fake tunnel child did not start")
    writeFileSync(childPidFile, String(child.pid))
  }

  if (effectiveMode === "auth") {
    console.error(JSON.stringify({ level: "ERROR", msg: "control plane returned HTTP 401 Unauthorized" }))
    setInterval(() => undefined, 1_000)
  } else if (effectiveMode === "exit") {
    setTimeout(() => process.exit(7), 50)
  } else {
    const retryMode = effectiveMode.startsWith("retry-")
    let recovered = false
    let errors = 0
    if (retryMode) {
      const emit = () => {
        errors++
        const error =
          effectiveMode === "retry-rate-limit"
            ? "controlplane client: unexpected status 429: rate_limit_exceeded"
            : "controlplane client: unexpected status 503: tunnel_transport_unavailable: Tunnel transport temporarily unavailable; retry the request"
        if (effectiveMode === "retry-text") console.error(`WARN poll failed; backing off: ${error}`)
        else console.error(JSON.stringify({ level: "WARN", msg: "poll failed; backing off", error }))
      }
      emit()
      const retries = setInterval(emit, 100)
      if (effectiveMode === "retry-recover")
        setTimeout(() => {
          recovered = true
          clearInterval(retries)
        }, 2_000)
    }
    if (effectiveMode === "mcp-error-forwarded") {
      console.error(
        JSON.stringify({
          level: "WARN",
          msg: "dispatcher received MCP upstream error; posted error response to control plane",
          rpc_method: "tools/call",
        }),
      )
    }
    if (effectiveMode === "mcp-discovery-upstream-error") {
      console.error(
        JSON.stringify({
          level: "WARN",
          msg: "dispatcher received MCP upstream error; posted error response to control plane",
          rpc_method: "server/discover",
          status_code: 502,
          failure_source: "target_transport",
          request_id: "diagnostic-request-id",
          error: "connection refused at https://internal.example.test/private?token=unlisted",
          response_content_type: "application/json",
        }),
      )
    }
    if (effectiveMode === "mcp-probe-unauthorized") {
      console.error(JSON.stringify({ level: "INFO", msg: "MCP OAuth startup probe got HTTP 401 Unauthorized" }))
    }
    if (effectiveMode === "mcp-upstream-forbidden") {
      console.error(
        JSON.stringify({
          level: "WARN",
          msg: "dispatcher received MCP upstream error; posted error response to control plane",
          error: "HTTP 403 Forbidden",
        }),
      )
    }
    if (!healthFile) throw new Error("missing --health-file")
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === "/readyz") return new Response("ready")
        if (url.pathname === "/metrics") {
          const now = Math.floor(Date.now() / 1_000)
          const last = retryMode
            ? recovered
              ? now
              : 0
            : effectiveMode === "offline"
              ? now - 300
              : effectiveMode === "unproven"
                ? 0
                : now
          return new Response(
            [
              `commands_poll_last_successful_timestamp_seconds ${last}`,
              "commands_poll_cycles_total 1",
              `commands_poll_errors_total ${retryMode ? errors : effectiveMode === "offline" ? 1 : 0}`,
            ].join("\n"),
          )
        }
        if (url.pathname === "/api/status") {
          return Response.json({
            version: "fake-1",
            uptime_seconds: 1,
            control_plane_route: { target: "fake.openai.test", route_mode: "direct", proxy_source: "none" },
            channels: [{ name: "main", probe_status: "ok" }],
          })
        }
        return new Response("not found", { status: 404 })
      },
    })
    writeFileSync(healthFile, `http://127.0.0.1:${server.port}/\n`)
  }
}
