import { afterEach, describe, expect, test } from "bun:test"
import { Option, Redacted } from "effect"
import { Flag } from "@opencode-ai/core/flag/flag"
import { ServerAuth } from "../../src/server/auth"

const original = {
  OPENCODE_SERVER_PASSWORD: Flag.OPENCODE_SERVER_PASSWORD,
  OPENCODE_SERVER_USERNAME: Flag.OPENCODE_SERVER_USERNAME,
}

afterEach(() => {
  Flag.OPENCODE_SERVER_PASSWORD = original.OPENCODE_SERVER_PASSWORD
  Flag.OPENCODE_SERVER_USERNAME = original.OPENCODE_SERVER_USERNAME
})

describe("ServerAuth", () => {
  test("does not emit auth headers without a password", () => {
    Flag.OPENCODE_SERVER_PASSWORD = undefined
    Flag.OPENCODE_SERVER_USERNAME = "alice"

    expect(ServerAuth.header()).toBeUndefined()
    expect(ServerAuth.headers()).toBeUndefined()
  })

  test("defaults to the opencode username", () => {
    Flag.OPENCODE_SERVER_PASSWORD = "secret"
    Flag.OPENCODE_SERVER_USERNAME = undefined

    expect(ServerAuth.headers()).toEqual({
      Authorization: `Basic ${Buffer.from("opencode:secret").toString("base64")}`,
    })
  })

  test("uses the configured username", () => {
    Flag.OPENCODE_SERVER_PASSWORD = "secret"
    Flag.OPENCODE_SERVER_USERNAME = "alice"

    expect(ServerAuth.headers()).toEqual({
      Authorization: `Basic ${Buffer.from("alice:secret").toString("base64")}`,
    })
  })

  test("prefers explicit credentials", () => {
    Flag.OPENCODE_SERVER_PASSWORD = "secret"
    Flag.OPENCODE_SERVER_USERNAME = "alice"

    expect(ServerAuth.headers({ password: "cli-secret", username: "bob" })).toEqual({
      Authorization: `Basic ${Buffer.from("bob:cli-secret").toString("base64")}`,
    })
  })

  test("validates decoded credentials against effect config", () => {
    const config = { password: Option.some("secret"), username: "alice", publicUrl: "" }

    expect(ServerAuth.required(config)).toBe(true)
    expect(ServerAuth.authorized({ username: "alice", password: Redacted.make("secret") }, config)).toBe(true)
    expect(ServerAuth.authorized({ username: "opencode", password: Redacted.make("secret") }, config)).toBe(false)
  })

  test("passwordless listeners only allow exact loopback bindings", () => {
    for (const host of ["localhost", "LOCALHOST.", "127.0.0.1", "127.22.33.44", "::1", "[::1]"]) {
      expect(() => ServerAuth.assertSafeListenHost(host, undefined)).not.toThrow()
    }
    for (const host of [
      "0.0.0.0", "::", "[::]", "192.168.1.25", "10.0.0.1",
      "8.8.8.8", "opencode.local", "localhost.evil.test",
      "", " ", "127.0.0.1.evil.test",
    ]) {
      expect(() => ServerAuth.assertSafeListenHost(host, undefined)).toThrow(
        "Refusing unauthenticated non-loopback OpenFork server bind",
      )
      expect(() => ServerAuth.assertSafeListenHost(host, "protected-secret")).not.toThrow()
    }
  })

  test("an empty password is not a remote-listener credential", () => {
    expect(() => ServerAuth.assertSafeListenHost("0.0.0.0", "")).toThrow(
      "Refusing unauthenticated non-loopback OpenFork server bind",
    )
    expect(() => ServerAuth.assertSafeListenHost("0.0.0.0", "    ")).toThrow(
      "Refusing unauthenticated non-loopback OpenFork server bind",
    )
  })
})
