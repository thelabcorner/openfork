import { defineConfig } from "electron-vite"
import type { Plugin } from "vite"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import baseConfig from "./electron.vite.config"

/**
 * Build exactly the Electron targets whose inputs changed. The normal
 * electron.vite.config.ts remains untouched for dev/CI/release builds.
 *
 * Rollup's getWatchFiles() contains the actually resolved build dependency
 * graph for each target, allowing subsequent builds to reuse unaffected
 * main/preload/renderer bundles even across different source revisions.
 */
export default defineConfig(async (env) => {
  const selected = new Set((process.env.OPENFORK_BUILD_TARGETS ?? "main,preload,renderer").split(","))
  const original = typeof baseConfig === "function" ? await baseConfig(env) : await baseConfig
  const config: typeof original = {}
  const root = path.resolve(import.meta.dirname, "../..")
  const destination = path.join(root, ".artifacts", "build-cache")
  for (const target of ["main", "preload", "renderer"] as const) {
    if (!selected.has(target)) continue
    const source = original[target]
    if (!source) throw new Error("Missing Electron Vite configuration for " + target)
    const capture: Plugin = {
      name: "openfork:incremental-watch-files-" + target,
      apply: "build",
      async generateBundle() {
        const files = [...new Set(this.getWatchFiles()
          .filter((value) => path.isAbsolute(value))
          .filter((value) => {
            const rel = path.relative(root, value).replaceAll("\\", "/")
            return !rel.startsWith("../") && !rel.split("/").includes("node_modules") &&
              !rel.split("/").includes("dist") && !rel.split("/").includes("out")
          }))].sort()
        await mkdir(destination, { recursive: true })
        await writeFile(path.join(destination, target + "-watch.json"), JSON.stringify({
          revision: 1, target, files,
        }, null, 2) + "\n")
      },
    }
    config[target] = { ...source, plugins: [...(source.plugins ?? []), capture] }
  }
  return config
})
