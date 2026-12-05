import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const probe = [
  'import config from "./electron-builder.config.ts"',
  'const includes = Array.isArray(config.extraResources) && config.extraResources.some((item) => typeof item === "object" && item.to === "openfork-runtime/")',
  'console.log(JSON.stringify({includes, beforePack: typeof config.beforePack === "function"}))',
].join(";")

describe("Desktop embedded runtime packaging stays explicit", () => {
  for (const channel of ["dev", "beta", "prod"] as const) {
    for (const enabled of [false, true]) {
      test(`${channel} with explicit embedded packaging ${enabled}`, () => {
        const result = spawnSync(process.execPath, ["-e", probe], {
          cwd: desktop,
          env: {
            ...process.env,
            OPENCODE_CHANNEL: channel,
            OPENFORK_EMBEDDED_RUNTIME_PACKAGING: enabled ? "1" : "0",
          },
          encoding: "utf8",
          timeout: 15_000,
        })
        expect(result.status).toBe(0)
        expect(result.stderr).toBe("")
        expect(JSON.parse(result.stdout)).toEqual({
          includes: enabled && channel !== "dev",
          beforePack: enabled && channel !== "dev",
        })
      })
    }
  }
})
