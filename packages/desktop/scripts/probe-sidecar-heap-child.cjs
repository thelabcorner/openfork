// Scalar-only V8 report emitted inside the actual Electron utility isolate.
const { getHeapStatistics } = require("node:v8")
const { parentPort, versions, execArgv, pid } = process
parentPort.postMessage({
  event: "probe",
  pid,
  heapLimitBytes: getHeapStatistics().heap_size_limit,
  oldSpaceMiB: Number(/^--max-old-space-size=(\\d+)$/.exec(execArgv.find((x) => x.startsWith("--max-old-space-size=")) || "")?.[1]) || null,
  node: versions.node,
  electron: versions.electron,
  v8: versions.v8,
})
setTimeout(() => process.exit(0), 100).unref()
