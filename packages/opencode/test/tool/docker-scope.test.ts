import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { localDockerEndpoint, resolveDockerScope, verifyComposeOwnership } from "@/docker/scope"
import { tmpdir } from "../fixture/fixture"

describe("Docker host and workspace boundary", () => {
  test("recognizes local socket schemes without falling back from remote contexts", () => {
    for (const endpoint of [
      "unix:///var/run/docker.sock",
      "unix:///run/user/1000/docker.sock",
      "unix:///home/user/.docker/desktop/docker.sock",
    ]) expect(localDockerEndpoint(endpoint)).toBe("unix")
    for (const endpoint of [
      "npipe:////./pipe/docker_engine",
      "npipe:////./pipe/dockerDesktopLinuxEngine",
      "npipe:////./pipe/dockerDesktopWindowsEngine",
    ]) expect(localDockerEndpoint(endpoint)).toBe("npipe")
    for (const endpoint of [
      undefined, null, "", "default", "ssh://localhost", "tcp://127.0.0.1:2375",
      "tcp://remote:2376", "http://localhost", "npipe:////other/pipe/docker_engine",
      "npipe:////./pipe/unrelated", "unix://remote/var/run/docker.sock",
      "unix:////server/share/docker.sock", "unix:///../docker.sock",
      "unix:///var/run/%2e%2e/docker.sock", "unix:///var/run/docker.sock?other",
      "unix:///var/run/docker.sock#other", "unix:///var/run/", "unix:///\0",
    ]) expect(localDockerEndpoint(endpoint)).toBeUndefined()
  })

  test("requires existing canonical scope and genuine Compose working-dir/config evidence", async () => {
    await using tmp = await tmpdir()
    const root = path.join(tmp.path, "root")
    const project = path.join(root, "project")
    const other = path.join(root, "other")
    const sibling = path.join(tmp.path, "root-sibling")
    await Promise.all([project, other, sibling].map((dir) => fs.mkdir(dir, { recursive: true })))
    const config = path.join(project, "compose.yaml")
    const override = path.join(project, "compose.override.yaml")
    const otherConfig = path.join(other, "compose.yaml")
    const outside = path.join(sibling, "compose.yaml")
    await Promise.all([config, override, otherConfig, outside].map((file) => fs.writeFile(file, "services: {}\n")))
    const scope = await resolveDockerScope(root, "project")
    expect(scope).toBeDefined()
    expect(scope?.root).toBe(await fs.realpath(root))
    expect(scope?.directory).toBe(await fs.realpath(project))
    expect(await resolveDockerScope(root, sibling)).toBeUndefined()
    expect(await resolveDockerScope(root, project)).toBeUndefined()
    for (const ambiguous of ["", "C:project", "C:/project", "C:\\project", "project/../project", "project\\..\\project", "\\\\host\\share", "/project"]) {
      expect(await resolveDockerScope(root, ambiguous)).toBeUndefined()
    }
    expect(await resolveDockerScope(root, "../root-sibling")).toBeUndefined()
    expect(await resolveDockerScope(root, "missing")).toBeUndefined()
    expect(await resolveDockerScope(root, config)).toBeUndefined()
    expect(await resolveDockerScope("relative", "project")).toBeUndefined()
    const owned = await verifyComposeOwnership(scope!, { workingDir: project, configFiles: [config, override] })
    expect(owned).toEqual({ directory: await fs.realpath(project), files: [await fs.realpath(config), await fs.realpath(override)] })
    expect(await verifyComposeOwnership(scope!, { workingDir: project, configFiles: config + "," + override })).toEqual(owned)
    for (const evidence of [
      { workingDir: sibling, configFiles: outside },
      { workingDir: other, configFiles: otherConfig },
      { workingDir: project, configFiles: [config, outside] },
      { workingDir: project, configFiles: [config, otherConfig] },
      { workingDir: project, configFiles: ["compose.yaml"] },
      { workingDir: project, configFiles: path.join(project, "missing.yml") },
      { workingDir: project, configFiles: project },
      { workingDir: project, configFiles: [] },
      { workingDir: project, configFiles: Array(17).fill(config) },
      { workingDir: project },
      { configFiles: config },
      {},
    ]) expect(await verifyComposeOwnership(scope!, evidence)).toBeUndefined()
  })

  test("rejects symlink or Windows junction escapes even with an apparently in-scope path", async () => {
    await using tmp = await tmpdir()
    const root = path.join(tmp.path, "root")
    const outside = path.join(tmp.path, "outside")
    await fs.mkdir(root)
    await fs.mkdir(outside)
    await fs.writeFile(path.join(outside, "compose.yaml"), "services: {}\n")
    const link = path.join(root, "link")
    await fs.symlink(outside, link, process.platform === "win32" ? "junction" : "dir")
    expect(await resolveDockerScope(root, "link")).toBeUndefined()
    const scope = await resolveDockerScope(root)
    expect(scope).toBeDefined()
    expect(await verifyComposeOwnership(scope!, { workingDir: link, configFiles: path.join(link, "compose.yaml") })).toBeUndefined()
    expect(await verifyComposeOwnership(scope!, { workingDir: root, configFiles: path.join(link, "compose.yaml") })).toBeUndefined()
  })
})
