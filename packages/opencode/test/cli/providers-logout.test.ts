import { afterAll, describe, expect } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { cliIt } from "../lib/cli-process"
import { resolveCliPath } from "../../src/claude/availability"

const fixtureRoot = mkdtempSync(path.join(tmpdir(), "openfork-claude-logout-"))
const fixtureBin = path.join(fixtureRoot, "bin")
const marker = path.join(fixtureBin, "claude-invoked.txt")
mkdirSync(fixtureBin, { recursive: true })

function systemPath() {
  return process.env.PATH ?? process.env.Path ?? ""
}

function claudeSearchPath() {
  // Keep the normal PATH (the CLI needs powershell/sh) but put the fixture
  // first so `resolveCliPath` can never select a real user installation.
  return [fixtureBin, systemPath()].filter(Boolean).join(path.delimiter)
}

function isolatedClaudeEnv() {
  return { PATH: claudeSearchPath() }
}

writeFileSync(
  path.join(fixtureBin, process.platform === "win32" ? "claude.cmd" : "claude"),
  process.platform === "win32"
    ? `@echo off\r\necho invoked>"${marker}"\r\nexit /b 0\r\n`
    : `#!/bin/sh\nprintf invoked > "${marker.replace(/"/g, '\\"')}"\nexit 0\n`,
)
if (process.platform !== "win32") chmodSync(path.join(fixtureBin, "claude"), 0o755)

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true })
})

function assertFixtureCliResolves() {
  const resolved = resolveCliPath({ PATH: claudeSearchPath() })
  expect(resolved?.startsWith(fixtureBin)).toBe(true)
}

describe("providers logout Claude identity", () => {
  cliIt.live(
    "native claude relays the CLI-owned account logout",
    ({ opencode }) =>
      Effect.gen(function* () {
        assertFixtureCliResolves()
        const home = path.join(fixtureRoot, "home")
        const data = path.join(home, ".local", "share")
        const authPath = path.join(data, "openfork", "auth.json")
        mkdirSync(home, { recursive: true })
        const result = yield* opencode.spawn(["providers", "logout", "claude"], {
          env: {
            ...isolatedClaudeEnv(),
            HOME: home,
            USERPROFILE: home,
            OPENCODE_TEST_HOME: home,
            XDG_DATA_HOME: data,
            XDG_CACHE_HOME: path.join(home, ".cache"),
            XDG_CONFIG_HOME: path.join(home, ".config"),
            XDG_STATE_HOME: path.join(home, ".local", "state"),
            OPENCODE_AUTH_CONTENT: JSON.stringify({
              claude: { type: "api", key: "legacy-placeholder" },
              "claude-api": { type: "api", key: "sk-ant-api-key" },
              "claude-code": { type: "api", key: "sk-ant-external-plugin" },
            }),
          },
        })
        opencode.expectExit(result, 0, "providers logout claude")
        expect(result.stdout).toContain("Claude CLI signed out")
        expect(existsSync(marker)).toBe(true)

        // The CLI-wide sign-out removes only the native placeholder entry; the
        // API-key and external-plugin identities keep their own credentials.
        const stored = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>
        expect(stored.claude).toBeUndefined()
        expect(stored["claude-api"]).toEqual({ type: "api", key: "sk-ant-api-key" })
        expect(stored["claude-code"]).toEqual({ type: "api", key: "sk-ant-external-plugin" })
      }),
    60_000,
  )

  cliIt.live(
    "claude-api and claude-code never invoke the Claude CLI logout",
    ({ opencode }) =>
      Effect.gen(function* () {
        assertFixtureCliResolves()
        rmSync(marker, { force: true })
        for (const provider of ["claude-api", "claude-code"]) {
          const result = yield* opencode.spawn(["providers", "logout", provider], { env: isolatedClaudeEnv() })
          opencode.expectExit(result, 0, `providers logout ${provider}`)
          expect(result.stdout).toContain("No credentials found")
        }
        expect(existsSync(marker)).toBe(false)
      }),
    60_000,
  )
})
