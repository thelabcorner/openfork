import fs from "node:fs/promises"
import path from "node:path"
import type { DockerTyped } from "@/docker/typed"

export const FIXTURE_ID = "c".repeat(64)
export const FIXTURE_PROJECT = "fixture-app"
export const FIXTURE_LOG = "fixture-log-ready"
export const FIXTURE_SECRET = "fixture-env-must-not-egress"

export const cases: readonly { input: DockerTyped.Input; marker: string }[] = [
  { input: { action: "status" }, marker: "fixture-server" },
  { input: { action: "discover" }, marker: "project name=fixture-app" },
  { input: { action: "overview", project: FIXTURE_PROJECT }, marker: "service name=web" },
  { input: { action: "containers", project: FIXTURE_PROJECT }, marker: FIXTURE_ID },
  { input: { action: "inspect", project: FIXTURE_PROJECT, container: FIXTURE_ID }, marker: "published=18080" },
  { input: { action: "logs", project: FIXTURE_PROJECT, container: FIXTURE_ID, tail: 10 }, marker: FIXTURE_LOG },
  { input: { action: "topology", project: FIXTURE_PROJECT }, marker: "compose_depends_on_label" },
  { input: { action: "diagnose", project: FIXTURE_PROJECT }, marker: "container_unhealthy" },
  { input: { action: "plan", operation: "restart", project: FIXTURE_PROJECT, container: FIXTURE_ID }, marker: "disposition=change" },
]

/** A real filesystem ownership witness paired with deterministic CLI responses.
 * No command is ever spawned; all three integration surfaces use the same data. */
export async function createDockerSurfaceFixture(rootPath: string) {
  const directory = await fs.realpath(rootPath)
  const config = path.join(directory, "compose.fixture.yaml")
  await fs.writeFile(config, "services: {}\n")
  return (input: DockerTyped.RunInput): DockerTyped.RunResult => {
    const args = input.argv
    let stdout: string
    if (args[1] === "context" && args[2] === "show") stdout = "fixture-local\n"
    else if (args[1] === "context" && args[2] === "inspect") {
      stdout = JSON.stringify({ Name: "fixture-local", Endpoints: { docker: { Host: "unix:///var/run/docker.sock" } } })
    } else {
      if (args[1] !== "--host" || args[2] !== "unix:///var/run/docker.sock") throw new Error("Docker fixture requires verified pinned endpoint")
      const command = args.slice(3)
      if (command[0] === "version") stdout = JSON.stringify({ Client: { Version: "fixture-client" }, Server: { Version: "fixture-server" } })
      else if (command[0] === "info") stdout = JSON.stringify("fixture-daemon")
      else if (command[0] === "compose" && command[1] === "version") stdout = JSON.stringify({ version: "fixture-compose" })
      else if (command[0] === "compose" && command[1] === "ls") {
        stdout = JSON.stringify([{ Name: FIXTURE_PROJECT, Status: "running(1)", ConfigFiles: config }])
      } else if (command[0] === "ps") {
        if (!command.includes("--no-trunc")) throw new Error("Docker fixture requires full immutable IDs")
        stdout = FIXTURE_ID + "\n"
      } else if (command[0] === "inspect") {
        if (!command.includes(FIXTURE_ID)) throw new Error("Docker fixture requires full immutable IDs")
        stdout = JSON.stringify({
          Id: FIXTURE_ID, Name: "/fixture-app-web-1", RestartCount: 2,
          Config: {
            Image: "fixture/web:test",
            Env: ["TOP_SECRET=" + FIXTURE_SECRET],
            Labels: {
              "com.docker.compose.project": FIXTURE_PROJECT,
              "com.docker.compose.service": "web",
              "com.docker.compose.project.working_dir": directory,
              "com.docker.compose.project.config_files": config,
              "com.docker.compose.depends_on": "db:service_started:false",
            },
          },
          State: { Status: "running", Running: true, ExitCode: 0, Paused: false, Restarting: false, Dead: false, StartedAt: "2026-01-01T00:00:00Z", FinishedAt: "0001-01-01T00:00:00Z", Health: { Status: "unhealthy" } },
          NetworkSettings: { Ports: { "8080/tcp": [{ HostIp: "127.0.0.1", HostPort: "18080" }] }, Networks: { "fixture-app_default": {} } },
          Mounts: [],
        })
      } else if (command[0] === "logs") {
        if (command.at(-1) !== FIXTURE_ID) throw new Error("Docker fixture requires verified full ID for logs")
        stdout = "2026-01-01T00:00:00Z " + FIXTURE_LOG + "\n"
      } else throw new Error("Unexpected Docker fixture command")
    }
    return { exitCode: 0, stdout, stderr: "" }
  }
}
