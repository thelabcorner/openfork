import { describe, expect, test } from "bun:test"
import { OxpCapabilitySearch } from "@/oxp/capability-search"
import { CAPABILITY_DESCRIPTIONS } from "@/oxp/prose"

// Independent holdout for the shared capability ranker. This measures retrieval,
// not model adoption, operation execution, or Docker availability. All cases
// use production descriptions, not a hand-authored Docker description.
const catalog = Object.entries(CAPABILITY_DESCRIPTIONS).map(([id, description]) => ({ id, description }))

describe("Docker AX discovery holdout", () => {
  const queries = [
    "docker",
    "docker compose project",
    "list running containers",
    "docker container logs",
    "inspect docker container health",
    "diagnose a crashing compose service",
    "docker compose service dependencies",
    "docker container published ports",
    "discover docker environment",
    "docker daemon status",
    "preview restarting a compose container",
    "plan stopping a Docker service container",
  ] as const

  for (const query of queries) {
    test(`retrieve Docker: ${query}`, () => {
      const ranked = OxpCapabilitySearch.rankCapabilities(catalog, query)
      expect(ranked.slice(0, 3).map((item) => item.id), query).toContain("docker")
      expect(ranked.every((item) => catalog.some((candidate) => candidate.id === item.id))).toBe(true)
    })
  }

  test("exact Docker identity ranks first", () => {
    expect(OxpCapabilitySearch.rankCapabilities(catalog, "docker")[0]?.id).toBe("docker")
  })

  const unrelated = [
    "git status history",
    "find symbol references",
    "read a file",
    "run unit tests",
    "search the internet for documentation",
    "show me browser tabs",
    "write a poem about a kitten",
  ] as const

  for (const query of unrelated) {
    test(`avoid hijacking unrelated intent: ${query}`, () => {
      expect(OxpCapabilitySearch.rankCapabilities(catalog, query)[0]?.id).not.toBe("docker")
    })
  }

  test("ranking cannot manufacture an absent or unauthorized Docker descriptor", () => {
    const withoutDocker = catalog.filter((item) => item.id !== "docker")
    const result = OxpCapabilitySearch.rankCapabilities(withoutDocker, "docker compose service health")
    expect(result.some((item) => item.id === "docker")).toBe(false)
  })

  test("does not turn capability discovery into a grant or execution receipt", () => {
    const result = OxpCapabilitySearch.rankCapabilities(catalog, "docker")
    expect(result[0]?.id).toBe("docker")
    expect(result[0]).not.toHaveProperty("grant")
    expect(result[0]).not.toHaveProperty("mutation")
    expect(result[0]).not.toHaveProperty("execution")
  })
})
