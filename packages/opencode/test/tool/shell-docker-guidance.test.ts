import { describe, expect, test } from "bun:test"
import { shellDockerGuidance, shellDockerRoute } from "@/tool/shell/docker-guidance"

describe("native Docker AX shell routing", () => {
  const positive = [
    ["docker version", { tool: "docker", intent: "environment" }],
    ["docker.exe compose version", { tool: "docker", intent: "environment" }],
    ["docker ps", { tool: "docker", intent: "containers" }],
    ["docker ps -a", { tool: "docker", intent: "containers" }],
    ["docker container ls --all", { tool: "docker", intent: "containers" }],
    ["docker compose ps", { tool: "docker", intent: "services" }],
    ["docker compose ps db", { tool: "docker", intent: "services", target: "db" }],
    ["docker inspect container-1", { tool: "docker", intent: "inspect", target: "container-1" }],
    ["docker container inspect a123", { tool: "docker", intent: "inspect", target: "a123" }],
    ["docker compose logs --tail 100 web", { tool: "docker", intent: "logs", target: "web", tail: 100 }],
    ["docker logs --tail=50 container-1", { tool: "docker", intent: "logs", target: "container-1", tail: 50 }],
    ["docker logs --tail=500 container-1", { tool: "docker", intent: "logs", target: "container-1", tail: 500 }],
    ["docker logs web", { tool: "docker", intent: "logs", target: "web" }],
  ] as const
  for (const [command, expected] of positive) {
    test(`recognizes bounded intent: ${command}`, () => {
      for (const dialect of ["bash", "zsh", "posix", "powershell", "cmd"]) {
        expect(shellDockerRoute(command, dialect)).toEqual(expected)
      }
    })
  }

  const abstain = [
    "docker --context remote ps",
    "docker -H tcp://host:2375 ps",
    "docker compose -f compose.yaml ps",
    "docker compose -p other ps",
    "docker compose logs -f web",
    "docker logs --tail 0 web",
    "docker logs --tail 501 web",
    "docker logs --tail 1000 web",
    "docker logs --tail 5000 web",
    "docker logs --tail=100 --since 1h web",
    "docker compose logs web db",
    "docker inspect --format json web",
    "docker compose up -d",
    "docker compose down -v",
    "docker restart web",
    "docker system prune -a",
    "docker exec web sh",
    "docker build .",
    "docker run alpine",
    "docker context use remote",
    "docker ps && docker logs web",
    "docker ps | head",
    "docker ps > result.txt",
    "docker ps; echo done",
    "docker ps\ndocker logs web",
    "docker logs $(echo web)",
    "docker logs \"$name\"",
    "docker logs %NAME%",
    "docker logs --help",
    "docker logs ../other",
    "echo docker ps",
    "sudo docker ps",
    "docker-compose ps",
  ] as const
  for (const command of abstain) {
    test(`preserves exact shell semantics: ${command}`, () => {
      for (const dialect of ["bash", "zsh", "posix", "powershell", "cmd"]) {
        expect(shellDockerRoute(command, dialect)).toBeUndefined()
      }
    })
  }

  test("unknown interpreter is not routed", () => {
    expect(shellDockerRoute("docker ps", "unknown")).toBeUndefined()
  })

  test("guidance is not execution, permission, or an invented contract", () => {
    const route = shellDockerRoute("docker compose logs --tail 100 web", "bash")!
    const result = shellDockerGuidance(route)
    expect(result.metadata).toEqual({ advisory: "docker-preferred", commandExecuted: false, recommendedTool: "docker", dockerIntent: "logs" })
    expect(result.output).toContain("was not executed")
    expect(result.output).toContain('tool({action:"describe",tool:"docker"})')
    expect(result.output).toContain("exact returned contract")
    expect(result.output).toContain("target: web")
    expect(result.output).toContain("requested tail: 100")
    expect(result.output).toContain("pass its full ID")
    expect(result.output).toContain("forceShell:true")
    expect(result.output).toContain("Do not use shell to bypass permission denial")
    expect(result.output).toContain("may be narrower")
  })
})
