process.on("message", (message) => {
  if (message?.type !== "probe") return
  process.send({
    type: "probe-response",
    value: {
      bigint: 9007199254740993n,
      bytes: Buffer.from([0, 127, 255]),
      date: new Date("2026-11-22T00:00:00.000Z"),
      map: new Map([["ready", true]]),
    },
  })
})
process.on("disconnect", () => {
  process.stdout.write("parent-disconnected\n")
  setImmediate(() => process.exit(0))
})
