import { describe, expect, test } from "bun:test"
import {
  resolveSidecarCpuArmDelay,
  SIDECAR_CPU_PROFILE_PREFIX,
  startSidecarCpuProfiler,
  summarizeSidecarCpuProfile,
  type SidecarCpuProfileData,
} from "./sidecar-cpu-profile"

const profile: SidecarCpuProfileData = {
  nodes: [
    { id: 1, callFrame: { functionName: "durableEventSerialize", url: "file:///C:/Users/ACCOUNT/AppData/Local/Programs/@opencode-aidesktop/resources/node-sidecar/chunks/123.js" } },
    { id: 2, callFrame: { functionName: "sensitive-name-APIKEY-DO-NOT-LOG", url: "https://private.example/api?token=SECRET" } },
    { id: 3, callFrame: { functionName: "internalTickCallback", url: "node:internal/process/task_queues" } },
    { id: 4, callFrame: { functionName: "dangerousSECRET", url: "file:///home/person/private-project.js" } },
    { id: 5, callFrame: { functionName: "reconstructV1History", url: "file:///repo/packages/opencode/src/session/message-v2.ts" } },
  ],
  samples: [1, 1, 1, 2, 3, 4, 5, 1],
  timeDeltas: [2_000, 2_000, 8_000, 2_000, 2_000, 2_000, 2_000, 2_000],
}

const waitFor = async (predicate: () => boolean) => {
  for (let i = 0; i < 60; i++) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("Timed out waiting for CPU profiler test event")
}

describe("bounded sidecar CPU profiler", () => {
  test("accepts only an explicitly bounded, decimal delayed-arm interval", () => {
    expect(resolveSidecarCpuArmDelay(undefined)).toBe(0)
    expect(resolveSidecarCpuArmDelay("0")).toBe(0)
    expect(resolveSidecarCpuArmDelay("120000")).toBe(120_000)
    expect(resolveSidecarCpuArmDelay("900000")).toBe(900_000)
    for (const invalid of ["", "900001", "00120", "-1", "1.5", "1e4", "Infinity", "999999999999"]) {
      expect(resolveSidecarCpuArmDelay(invalid)).toBeNull()
    }
  })

  test("delays inspector connection until armed, preserving both captures for later runtime work", async () => {
    const posts: string[] = []
    const reports: string[] = []
    let constructed = 0
    let disconnected = 0
    const fake = {
      connect() { constructed++ },
      disconnect() { disconnected++ },
      post(method: string, _params: object, callback: (error: Error | null, result?: unknown) => void) {
        posts.push(method)
        queueMicrotask(() => callback(null, method === "Profiler.stop" ? { profile } : {}))
      },
    }
    const profiler = startSidecarCpuProfiler({
      enabled: true,
      armAfterMs: 60,
      maxCaptures: 1,
      sessionFactory: () => fake,
      report: (line) => reports.push(line),
    })
    try {
      expect(profiler.enabled).toBe(true)
      expect(constructed).toBe(0)
      profiler.onSample({ eventLoopDelayMaxMs: 1900, gcPauseMaxMs: 10, windowStartUnixMs: 1 })
      await Promise.resolve()
      expect(constructed).toBe(0)
      expect(posts).toHaveLength(0)
      expect(reports.some((line) => line.includes('"event":"scheduled"'))).toBe(true)
      await waitFor(() => posts.includes("Profiler.start"))
      expect(constructed).toBe(1)
      // No startup-window sample can spend the post-arm capture budget.
      expect(posts.filter((method) => method === "Profiler.stop")).toHaveLength(0)
      profiler.onSample({ eventLoopDelayMaxMs: 1300, gcPauseMaxMs: 25, windowStartUnixMs: 2 })
      await waitFor(() => disconnected === 1)
      expect(posts.filter((method) => method === "Profiler.stop")).toHaveLength(1)
      expect(reports.filter((line) => line.includes('"event":"stall-profile"'))).toHaveLength(1)
    } finally {
      profiler.stop()
    }
  })

  test("stopping before delayed arming never opens an inspector session", async () => {
    let created = 0
    const profiler = startSidecarCpuProfiler({
      enabled: true,
      armAfterMs: 30,
      report: () => {},
      sessionFactory: () => { created++; throw new Error("cannot run") },
    })
    profiler.stop()
    await new Promise((resolve) => setTimeout(resolve, 65))
    expect(created).toBe(0)
  })

  test("invalid arm delay refuses profiling without connecting or reporting raw env data", () => {
    let created = 0
    const reports: string[] = []
    const profiler = startSidecarCpuProfiler({
      enabled: true,
      armAfterMs: -10,
      report: (line) => reports.push(line),
      sessionFactory: () => { created++; throw new Error("cannot run") },
    })
    expect(profiler.enabled).toBe(false)
    expect(created).toBe(0)
    expect(reports).toHaveLength(1)
    expect(reports[0]).toContain('"reason":"invalid-arm-delay"')
  })

  test("only reports sanitized, sample-weighted JS functions, never raw inspector URLs", () => {
    const summary = summarizeSidecarCpuProfile(profile)
    expect(summary).toMatchObject({
      sampleCount: 8,
      ignoredOldSamples: 0,
      frameCount: 5,
    })
    expect(summary.hottest[0]).toMatchObject({
      source: "openfork-bundle",
      function: "durableEventSerialize",
      selfSamples: 4,
      sharePct: 50,
    })
    expect(summary.hottest.some((row) => row.function === "reconstructV1History")).toBe(true)
    const value = JSON.stringify(summary)
    for (const privateValue of [
      "ACCOUNT", "Users", "SECRET", "sensitive-name", "private.example", "home/person", "private-project", "APIKEY",
    ]) expect(value).not.toContain(privateValue)
    expect(summary.hottest.some((row) => row.function === "[external]")).toBe(true)
  })

  test("handles malformed, absent and unknown frames without reflecting arbitrary content", () => {
    expect(summarizeSidecarCpuProfile({}).sampleCount).toBe(0)
    const summary = summarizeSidecarCpuProfile({
      nodes: [
        { id: 1, callFrame: { functionName: "my_SECRET", url: "data:text/javascript,SECRET" } },
        { id: 2, callFrame: { functionName: "script_SECRET", url: "https://private.example/resources/node-sidecar/chunks/evil.js" } },
      ],
      samples: [0, 1, 2, 7],
    })
    expect(summary.sampleCount).toBe(4)
    expect(JSON.stringify(summary)).not.toContain("SECRET")
    expect(summary.hottest.some((row) => row.source === "native-or-unknown")).toBe(true)
  })

  test("retains bounded, sanitized parent stacks to attribute anonymous hot frames", () => {
    const summary = summarizeSidecarCpuProfile({
      nodes: [
        { id: 20, callFrame: { functionName: "eventDispatch", url: "file:///build/packages/core/src/event.ts" }, children: [21] },
        { id: 21, callFrame: { functionName: "encodePayload", url: "file:///build/packages/core/src/event.ts" }, children: [22] },
        { id: 22, callFrame: { functionName: "", url: "file:///build/packages/core/src/event.ts" } },
      ],
      samples: [22, 22, 22, 21],
    })
    expect(summary.hottestStacks[0]).toEqual({
      frames: [
        "openfork-source:eventDispatch",
        "openfork-source:encodePayload",
        "openfork-source:[anonymous]",
      ],
      selfSamples: 3,
      sharePct: 75,
    })
    expect(summary.hottestStacks.length).toBeLessThanOrEqual(8)
    expect(JSON.stringify(summary)).not.toContain("file:///")
  })

  test("is disabled by default, with no inspector connection or network listener", () => {
    let constructed = false
    const profiler = startSidecarCpuProfiler({
      enabled: false,
      sessionFactory: () => { constructed = true; throw new Error("should not start") },
    })
    expect(profiler.enabled).toBe(false)
    profiler.onSample({ eventLoopDelayMaxMs: 900, gcPauseMaxMs: 0, windowStartUnixMs: 1 })
    profiler.stop()
    expect(constructed).toBe(false)
  })

  test("capturing the stall samples once closes the profile session at a bounded capture budget", async () => {
    const posts: string[] = []
    const messages: string[] = []
    let disconnected = 0
    let connected = 0
    const fake = {
      connect() { connected++ },
      disconnect() { disconnected++ },
      post(method: string, _params: object, callback: (error: Error | null, result?: unknown) => void) {
        posts.push(method)
        queueMicrotask(() => callback(null, method === "Profiler.stop" ? { profile } : {}))
      },
    }
    const profiler = startSidecarCpuProfiler({
      enabled: true,
      sessionFactory: () => fake,
      report: (message) => messages.push(message),
      maxCaptures: 1,
      windowMs: 100,
    })
    try {
      await waitFor(() => posts.includes("Profiler.start"))
      expect(connected).toBe(1)
      profiler.onSample({ eventLoopDelayMaxMs: 200, gcPauseMaxMs: 0, windowStartUnixMs: 7 })
      expect(posts.filter((entry) => entry === "Profiler.stop")).toHaveLength(0)
      profiler.onSample({ eventLoopDelayMaxMs: 950, gcPauseMaxMs: 10, windowStartUnixMs: 8 })
      await waitFor(() => disconnected === 1)
      expect(posts.filter((entry) => entry === "Profiler.stop")).toHaveLength(1)
      profiler.onSample({ eventLoopDelayMaxMs: 1100, gcPauseMaxMs: 20, windowStartUnixMs: 9 })
      expect(posts.filter((entry) => entry === "Profiler.stop")).toHaveLength(1)
      const recorded = messages.filter((value) => value.includes('"stall-profile"'))
      expect(recorded).toHaveLength(1)
      expect(recorded[0]?.startsWith(SIDECAR_CPU_PROFILE_PREFIX)).toBe(true)
      const event = JSON.parse(recorded[0]!.slice(SIDECAR_CPU_PROFILE_PREFIX.length))
      expect(event).toMatchObject({
        role: "external-node-sidecar",
        windowStartUnixMs: 8,
        eventLoopDelayMaxMs: 950,
        gcPauseMaxMs: 10,
        sampleCount: 8,
      })
      expect(posts).toContain("Profiler.setSamplingInterval")
      expect(JSON.stringify(messages)).not.toContain("SECRET")
    } finally {
      profiler.stop()
    }
    expect(disconnected).toBe(1)
  })

  test("rotates only after the memory sampler checked the event-loop window", async () => {
    let clock = 1_000
    const posts: string[] = []
    const fake = {
      connect() {},
      disconnect() {},
      post(method: string, _params: object, callback: (error: Error | null, result?: unknown) => void) {
        posts.push(method)
        queueMicrotask(() => callback(null, method === "Profiler.stop" ? { profile } : {}))
      },
    }
    const profiler = startSidecarCpuProfiler({
      enabled: true,
      sessionFactory: () => fake,
      report: () => {},
      now: () => clock,
      windowMs: 100,
      maxCaptures: 1,
    })
    try {
      await waitFor(() => posts.includes("Profiler.start"))
      clock = 1_150
      // A quiet window rotates and starts fresh without reporting a stall.
      profiler.onSample({ eventLoopDelayMaxMs: 20, gcPauseMaxMs: 1, windowStartUnixMs: 1000 })
      await waitFor(() => posts.filter((value) => value === "Profiler.start").length === 2)
      expect(posts.filter((value) => value === "Profiler.stop")).toHaveLength(1)
      clock = 1_400
      // The triggering sample must be evaluated BEFORE an expired window is
      // discarded; otherwise the 1,000ms stall stack is lost to timer order.
      profiler.onSample({ eventLoopDelayMaxMs: 1000, gcPauseMaxMs: 4, windowStartUnixMs: 1200 })
      await waitFor(() => posts.filter((value) => value === "Profiler.stop").length === 2)
      expect(posts.filter((value) => value === "Profiler.start")).toHaveLength(2)
    } finally {
      profiler.stop()
    }
  })

  test("inspector initialization failure is fail-open and error text is not logged", async () => {
    const messages: string[] = []
    let disconnected = 0
    const profiler = startSidecarCpuProfiler({
      enabled: true,
      sessionFactory: () => ({
        connect() {},
        disconnect() { disconnected++ },
        post(method, _, callback) {
          queueMicrotask(() => callback(new Error("private endpoint TOKEN=NEVER_LOG")))
        },
      }),
      report: (line) => messages.push(line),
    })
    try {
      await waitFor(() => disconnected === 1)
      expect(messages.some((line) => line.includes('"profiler-unavailable"'))).toBe(true)
      expect(JSON.stringify(messages)).not.toContain("TOKEN")
      expect(JSON.stringify(messages)).not.toContain("NEVER_LOG")
    } finally {
      profiler.stop()
    }
  })
})
