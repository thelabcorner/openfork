import { describe, expect, test } from "bun:test"
import { dockerAmbientOverrides, dockerChildEnvironment } from "@/docker/environment"

describe("Docker child environment", () => {
  test("retains ordinary host state, drops context/project selectors, credentials and injection channels", () => {
    const source = {
      PATH: "host-path", HOME: "host-home", SYSTEMROOT: "host-root", LANG: "en_US.UTF-8",
      DOCKER_HOST: "ssh://example.invalid", docker_context: "remote", DOCKER_CONFIG: "alternate",
      DOCKER_CLI_PLUGIN_EXTRA_DIRS: "untrusted", COMPOSE_PROJECT_NAME: "other", compose_file: "other.yml",
      COMPOSE_ENV_FILES: "other.env", BUILDKIT_HOST: "remote", BUILDX_CONFIG: "other",
      CONTAINER_HOST: "remote", SSH_AUTH_SOCK: "socket", GIT_SSH_COMMAND: "untrusted",
      OPENAI_API_KEY: "secret", AUTH_TOKEN: "secret", DATABASE_URL: "postgres://user:pass@host/db",
      NODE_OPTIONS: "--require injected", LD_PRELOAD: "injected", HTTPS_PROXY: "http://proxy.invalid",
      UNDEFINED: undefined,
    }
    expect(dockerChildEnvironment(source)).toEqual({
      PATH: "host-path", HOME: "host-home", SYSTEMROOT: "host-root", LANG: "en_US.UTF-8",
    })
    expect(source.DOCKER_HOST).toBe("ssh://example.invalid")
    expect(dockerAmbientOverrides(source)).toEqual([
      "BUILDKIT_HOST", "BUILDX_CONFIG", "COMPOSE_ENV_FILES", "COMPOSE_FILE", "COMPOSE_PROJECT_NAME",
      "CONTAINER_HOST", "DOCKER_CLI_PLUGIN_EXTRA_DIRS", "DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_HOST",
    ])
    expect(JSON.stringify(dockerAmbientOverrides(source))).not.toContain("example.invalid")
  })
})
