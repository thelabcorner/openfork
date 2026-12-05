import { describe, expect, test } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { httpClient } from "@opencode-ai/core/effect/app-node-platform"
import { Effect, Exit, Layer } from "effect"
import { FetchHttpClient, HttpClient } from "effect/unstable/http"
import { Agent } from "../../src/agent/agent"
import { Truncate } from "@/tool/truncate"
import { WebFetchTool, webfetchAlwaysPatterns } from "../../src/tool/webfetch"
import { classifyGitHubFetch, githubFetchGuidance } from "../../src/tool/github-fetch-guidance"
import { classify as classifyGithub } from "../../src/tool/github"
import { SessionID, MessageID } from "../../src/session/schema"
import { Tool } from "@/tool/tool"
import { nativeIdentity, type Registration } from "@/tool/capability"
import { testEffect } from "../lib/effect"

const it = testEffect(
  LayerNode.compile(LayerNode.group([httpClient, Truncate.node, Agent.node]), [
    [httpClient, FetchHttpClient.layer as Layer.Layer<HttpClient.HttpClient>],
  ]),
)

const ctx = {
  sessionID: SessionID.make("ses_test"),
  messageID: MessageID.make("msg_message"),
  callID: "",
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
}

const githubRegistration: Registration = {
  identity: nativeIdentity("github"),
  kind: "lazy",
  description: "test GitHub capability",
  inputSchema: { type: "object" },
  invokeSemantic: () => Effect.die(new Error("routing must not invoke another tool")),
  authorize: () => Effect.void,
  authorityBinding: "native:github",
  classifyWorkspaceMutation: () => false,
  codeCallable: true,
  lifetime: "inline",
}
const githubContext: Tool.Context = {
  ...ctx,
  permissionRuleset: [{ permission: "*", pattern: "*", action: "allow" }],
  captureCapabilities: () => Effect.succeed({ generation: "webfetch-routing-test", entries: [githubRegistration] }),
}

const withFetch = <A, E, R>(
  fetch: (req: Request) => Response | Promise<Response>,
  fn: (url: URL) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => Bun.serve({ port: 0, fetch })),
    (server) => fn(server.url),
    (server) => Effect.sync(() => server.stop(true)),
  )

const exec = Effect.fn("WebFetchToolTest.exec")(function* (args: Tool.InferParameters<typeof WebFetchTool>) {
  const info = yield* WebFetchTool
  const tool = yield* info.init()
  return yield* tool.execute(args, ctx)
})

describe("tool.webfetch", () => {
  test("never saves blanket allow on a webfetch approval", () => {
    expect(webfetchAlwaysPatterns("https://opencode.ai/docs/x?y#z")).toEqual([
      "https://opencode.ai",
      "https://opencode.ai/*",
    ])
    expect(webfetchAlwaysPatterns("HTTPS://OpenCode.ai:8443")).toEqual([
      "HTTPS://OpenCode.ai:8443",
      "HTTPS://OpenCode.ai:8443/*",
    ])
    expect(webfetchAlwaysPatterns("https://evil.com\\@opencode.ai/x")).toEqual([
      "https://evil.com",
      "https://evil.com/*",
    ])
    for (const url of ["https://opencode.ai@evil.com/x", "https://opencode.ai\t.evil.com/", "ftp://opencode.ai/x"]) {
      expect(webfetchAlwaysPatterns(url)).toEqual([url])
    }
    for (const url of ["https://*/x", "https://*.com/x", "https://opencode.ai@evil.com/x?y"]) {
      expect(webfetchAlwaysPatterns(url)).toEqual([])
    }
  })

  it.instance("scopes a successful webfetch's persistent approval to its origin", () =>
    withFetch(
      () => new Response("ok", { headers: { "content-type": "text/plain" } }),
      (url) =>
        Effect.gen(function* () {
          const info = yield* WebFetchTool
          const tool = yield* info.init()
          const asks: Array<{ patterns: string[]; always: string[] }> = []
          const requested = new URL("/doc?format=raw", url).toString()
          const result = yield* tool.execute(
            { url: requested, format: "text" },
            { ...ctx, ask: (input) => Effect.sync(() => { asks.push({ patterns: [...input.patterns], always: [...input.always] }) }) },
          )
          expect(result.output).toBe("ok")
          expect(asks).toEqual([{ patterns: [requested], always: [url.origin, `${url.origin}/*`] }])
        }),
    ),
  )

  it.instance("returns image responses as file attachments", () =>
    Effect.gen(function* () {
      const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
      yield* withFetch(
        () => new Response(bytes, { status: 200, headers: { "content-type": "IMAGE/PNG; charset=binary" } }),
        (url) =>
          Effect.gen(function* () {
            const result = yield* exec({ url: new URL("/image.png", url).toString(), format: "markdown" })
            expect(result.output).toBe("Image fetched successfully")
            expect(result.attachments).toBeDefined()
            expect(result.attachments?.length).toBe(1)
            expect(result.attachments?.[0].type).toBe("file")
            expect(result.attachments?.[0].mime).toBe("image/png")
            expect(result.attachments?.[0].url.startsWith("data:image/png;base64,")).toBe(true)
            expect(result.attachments?.[0]).not.toHaveProperty("id")
            expect(result.attachments?.[0]).not.toHaveProperty("sessionID")
            expect(result.attachments?.[0]).not.toHaveProperty("messageID")
          }),
      )
    }),
  )

  it.instance("keeps svg as text output", () =>
    withFetch(
      () =>
        new Response('<svg xmlns="http://www.w3.org/2000/svg"><text>hello</text></svg>', {
          status: 200,
          headers: { "content-type": "image/svg+xml; charset=UTF-8" },
        }),
      (url) =>
        Effect.gen(function* () {
          const result = yield* exec({ url: new URL("/image.svg", url).toString(), format: "html" })
          expect(result.output).toContain("<svg")
          expect(result.attachments).toBeUndefined()
        }),
    ),
  )

  it.instance("keeps text responses as text output", () =>
    withFetch(
      () =>
        new Response("hello from webfetch", {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
      (url) =>
        Effect.gen(function* () {
          const result = yield* exec({ url: new URL("/file.txt", url).toString(), format: "text" })
          expect(result.output).toBe("hello from webfetch")
          expect(result.attachments).toBeUndefined()
        }),
    ),
  )

  it.instance("extracts text from html without scripts or styles", () =>
    withFetch(
      () =>
        new Response(
          "<html><head><style>.hidden{}</style><script>alert('x')</script></head><body>Hello <b>world</b></body></html>",
          {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          },
        ),
      (url) =>
        Effect.gen(function* () {
          const result = yield* exec({ url: new URL("/page.html", url).toString(), format: "text" })
          expect(result.output).toBe("Hello world")
          expect(result.attachments).toBeUndefined()
        }),
    ),
  )

  it.instance("bounds chunked response bodies before buffering past the 5MB limit", () =>
    withFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(3 * 1024 * 1024))
              controller.enqueue(new Uint8Array(3 * 1024 * 1024))
              controller.close()
            },
          }),
          { headers: { "content-type": "text/plain" } },
        ),
      (url) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(exec({ url: new URL("/chunked.txt", url).toString(), format: "text" }))
          expect(Exit.isFailure(exit)).toBe(true)
        }),
    ),
  )
})

describe("tool.webfetch github AX routing", () => {
  const raw = "https://raw.githubusercontent.com/storytold/vectorcraft/main/crates/geom/src/lib.rs"

  test("gives concrete, non-fetched REST guidance for raw source RAG", () => {
    const result = githubFetchGuidance(raw, "markdown")!
    expect(result.metadata).toEqual({
      advisory: "github-preferred",
      contentFetched: false,
      recommendedTool: "github",
      kind: "file",
    })
    expect(result.output).toContain('"endpoint":"repos/storytold/vectorcraft/contents/crates/geom/src/lib.rs"')
    expect(result.output).toContain('"ref":"main"')
    expect(result.output).toContain('"Accept":"application/vnd.github.raw+json"')
    expect(result.output).toContain("not an error")
    expect(result.output).toContain("forceWeb:true")
    expect(result.output).toContain("403/rate-limit exhaustion")
    expect(result.output).toContain("private repository files")
    const route = classifyGitHubFetch(raw, "text")!
    const input = JSON.parse(route.example.slice("github(".length, -1))
    expect(classifyGithub(input).access).toBe("read")
  })

  test("recognizes repo, blob, directory, issue and pull source workflows", () => {
    const cases: [string, string, string][] = [
      ["https://github.com/storytold/vectorcraft", "repository", '"repo","view"'],
      ["https://github.com/storytold/vectorcraft/", "repository", '"repo","view"'],
      [
        "https://github.com/storytold/vectorcraft/blob/main/crates/geom/src/projective.rs",
        "file",
        '"endpoint":"repos/storytold/vectorcraft/contents/crates/geom/src/projective.rs"',
      ],
      [
        "https://github.com/storytold/vectorcraft/tree/main/crates/geom",
        "directory",
        '"endpoint":"repos/storytold/vectorcraft/contents/crates/geom"',
      ],
      ["https://github.com/storytold/vectorcraft/issues/17", "issue", '"issue","view","17"'],
      ["https://github.com/storytold/vectorcraft/pull/29", "pull", '"pr","view","29"'],
      ["https://github.com/storytold/vectorcraft/pull/29.diff", "pull", '"pr","diff","29"'],
      [
        "https://api.github.com/repos/storytold/vectorcraft/issues/17",
        "api",
        '"repos/storytold/vectorcraft/issues/17"',
      ],
    ]
    for (const [url, kind, command] of cases) {
      const result = githubFetchGuidance(url, "text")
      expect(String(result?.metadata.kind)).toBe(kind)
      expect(result?.output).toContain(command)
      const example = classifyGitHubFetch(url, "text")!.example
      const input = JSON.parse(example.slice("github(".length, -1))
      expect(classifyGithub(input).access).toBe("read")
    }
  })

  test("resolves OpenWrt raw.githubusercontent.com release branches into actionable GitHub content lookups", () => {
    const cases = [
      [
        "https://raw.githubusercontent.com/openwrt/openwrt/openwrt-22.03/target/linux/ipq40xx/base-files/lib/upgrade/linksys.sh",
        "openwrt-22.03",
        "repos/openwrt/openwrt/contents/target/linux/ipq40xx/base-files/lib/upgrade/linksys.sh",
      ],
      [
        "https://raw.githubusercontent.com/openwrt/openwrt/openwrt-23.05/package/base-files/files/bin/config_generate",
        "openwrt-23.05",
        "repos/openwrt/openwrt/contents/package/base-files/files/bin/config_generate",
      ],
    ] as const
    for (const [url, ref, endpoint] of cases) {
      const route = classifyGitHubFetch(url, "markdown")!
      const input = JSON.parse(route.example.slice("github(".length, -1))
      expect(input).toEqual({
        action: "api",
        repo: "openwrt/openwrt",
        endpoint,
        params: { ref },
        headers: { Accept: "application/vnd.github.raw+json" },
      })
      expect(classifyGithub(input).access).toBe("read")
      const guidance = githubFetchGuidance(url, "markdown")!
      expect(guidance.metadata.contentFetched).toBe(false)
      expect(guidance.output).toContain("ref/path split")
      expect(guidance.output).not.toContain('action":"catalog"')
    }
  })

  test("supports versioned GitHub blob/raw paths and tags without redirecting other GitHubusercontent CDNs", () => {
    for (const url of [
      "https://github.com/openwrt/openwrt/blob/openwrt-22.03/target/linux/ipq40xx/base-files/lib/upgrade/linksys.sh",
      "https://github.com/openwrt/openwrt/raw/openwrt-22.03/target/linux/ipq40xx/base-files/lib/upgrade/linksys.sh",
      "https://raw.githubusercontent.com/example/repo/v1.2.3/src/index.ts",
      "https://raw.githubusercontent.com/example/repo/23.05/src/index.ts",
    ]) {
      const route = classifyGitHubFetch(url, "text")!
      expect(route.kind).toBe("file")
      const input = JSON.parse(route.example.slice("github(".length, -1))
      expect(classifyGithub(input).access).toBe("read")
      expect(input.params.ref).not.toBe("main")
    }
    expect(
      classifyGitHubFetch(
        "https://objects.githubusercontent.com/github-production-release-asset-2e65be/123/object",
        "text",
      ),
    ).toBeUndefined()
    expect(classifyGitHubFetch("https://avatars.githubusercontent.com/u/123?v=4", "text")).toBeUndefined()
  })

  test("understands raw links with GitHub's explicit refs/heads and refs/tags prefix", () => {
    for (const [url, expectedRef, expectedFile] of [
      [
        "https://raw.githubusercontent.com/openwrt/openwrt/refs/heads/openwrt-23.05/package/base-files/files/bin/config_generate",
        "openwrt-23.05",
        "package/base-files/files/bin/config_generate",
      ],
      ["https://raw.githubusercontent.com/owner/repo/refs/heads/main/README.md", "main", "README.md"],
      ["https://raw.githubusercontent.com/owner/repo/refs/tags/v1.2.3/docs/setup.md", "v1.2.3", "docs/setup.md"],
      ["https://github.com/owner/repo/blob/refs/heads/main/src/index.ts", "main", "src/index.ts"],
    ] as const) {
      const route = classifyGitHubFetch(url, "text")!
      const input = JSON.parse(route.example.slice("github(".length, -1))
      expect(input.params.ref).toBe(expectedRef)
      expect(input.endpoint).toBe(
        `repos/${url.includes("openwrt") ? "openwrt/openwrt" : "owner/repo"}/contents/${expectedFile}`,
      )
      expect(classifyGithub(input).access).toBe("read")
    }
  })

  test("routes GitHub Gist raw, page and REST URLs through a real read-only Gist endpoint", () => {
    const revision = "0123456789abcdef0123456789abcdef01234567"
    for (const [url, endpoint, filename] of [
      [
        `https://gist.githubusercontent.com/octocat/89abcdef12345678/raw/${revision}/hello.js`,
        `gists/89abcdef12345678/${revision}`,
        "hello.js",
      ],
      [
        "https://gist.githubusercontent.com/octocat/89abcdef12345678/raw/hello.js",
        "gists/89abcdef12345678",
        "hello.js",
      ],
      ["https://gist.githubusercontent.com/octocat/89abcdef12345678/raw", "gists/89abcdef12345678", null],
      ["https://gist.github.com/octocat/89abcdef12345678", "gists/89abcdef12345678", null],
      ["https://gist.github.com/89abcdef12345678", "gists/89abcdef12345678", null],
      ["https://api.github.com/gists/89abcdef12345678", "gists/89abcdef12345678", null],
      [`https://api.github.com/gists/89abcdef12345678/${revision}`, `gists/89abcdef12345678/${revision}`, null],
    ] as const) {
      const route = classifyGitHubFetch(url, "markdown")!
      expect(route.kind).toBe("gist")
      const input = JSON.parse(route.example.slice("github(".length, -1))
      expect(input).toEqual({ action: "api", endpoint })
      expect(classifyGithub(input).access).toBe("read")
      const result = githubFetchGuidance(url, "markdown")!
      expect(result.metadata).toMatchObject({ recommendedTool: "github", kind: "gist", contentFetched: false })
      expect(result.output).toContain("files map")
      expect(result.output).toContain("truncated")
      if (filename) expect(result.output).toContain(filename)
    }
  })

  test("routes legacy raw.github.com and safe raw/pretty GitHub query links, not arbitrary query strings", () => {
    for (const url of [
      "https://raw.github.com/owner/repo/main/src/example.ts",
      "https://github.com/owner/repo/blob/main/src/example.ts?raw=1",
      "https://github.com/owner/repo/blob/main/src/example.ts?plain=1",
      "https://github.com/owner/repo/raw/main/src/example.ts?raw=1",
    ]) {
      const route = classifyGitHubFetch(url, "markdown")!
      expect(route.kind).toBe("file")
      expect(route.example).toContain('"endpoint":"repos/owner/repo/contents/src/example.ts"')
      expect(classifyGithub(JSON.parse(route.example.slice("github(".length, -1))).access).toBe("read")
    }
    for (const url of [
      "https://github.com/owner/repo/blob/main/file.rs?raw=1&token=secret",
      "https://github.com/owner/repo/blob/main/file.rs?raw=true",
      "https://raw.githubusercontent.com/owner/repo/main/file.rs?plain=1",
      "https://gist.githubusercontent.com/owner/89abcdef12345678/raw/code.ts?token=secret",
    ])
      expect(classifyGitHubFetch(url, "text")).toBeUndefined()
  })

  test("keeps CDN assets, binary raw files, and lookalike hosts on the HTTP fetch path", () => {
    for (const url of [
      "https://avatars.githubusercontent.com/u/12?v=4",
      "https://user-images.githubusercontent.com/12/3456.png",
      "https://camo.githubusercontent.com/abc012/def456",
      "https://objects.githubusercontent.com/github-production-release-asset/123/asset?X-Amz-Signature=abc",
      "https://media.githubusercontent.com/media/owner/repo/main/photo.png",
      "https://github-production-user-asset-6210df.s3.amazonaws.com/123/image.png",
      "https://github.com/owner/repo/releases/download/v1.2.3/release.tar.gz",
      "https://github.com/owner/repo/archive/refs/heads/main.zip",
      "https://raw.githubusercontent.com/owner/repo/main/photo.jpg",
      "https://raw.githubusercontent.com/owner/repo/main/bundle.wasm",
      "https://gist.githubusercontent.com/octocat/89abcdef12345678/raw/photo.png",
      "https://raw.githubusercontent.com.evil.example/owner/repo/main/code.ts",
      "https://gist.githubusercontent.com.evil.example/owner/89abcdef12345678/raw/code.ts",
    ]) {
      expect(classifyGitHubFetch(url, "text")).toBeUndefined()
    }
  })

  test("abstains from ambiguous or non-repository web traffic", () => {
    for (const url of [
      "https://example.com/page",
      "https://github.com.evil.example/storytold/vectorcraft/blob/main/file.rs",
      "https://gist.github.com/user/abc",
      "https://github.example.com/owner/repo",
      "https://codeload.github.com/storytold/vectorcraft/zip/main",
      "https://patch-diff.githubusercontent.com/raw/storytold/vectorcraft/pull/123.diff",
      "https://github.com/marketplace",
      "http://raw.githubusercontent.com/storytold/vectorcraft/main/file.rs",
      "https://raw.githubusercontent.com/owner/repo/main/file.rs?token=private",
      "https://raw.githubusercontent.com/owner/repo/main/dir%2ffile.rs",
      "not a url",
      "",
    ]) {
      expect(githubFetchGuidance(url, "markdown")).toBeUndefined()
    }
    expect(githubFetchGuidance(raw, "html")).toBeUndefined()
    expect(classifyGitHubFetch("https://github.com/owner/repo/blob/main/file.rs#L18", "text")?.kind).toBe("file")
  })

  test("ambiguous slash-bearing refs receive discovery guidance, not a guessed contents path", () => {
    const result = githubFetchGuidance("https://raw.githubusercontent.com/o/r/feature/big-change/src/mod.rs", "text")!
    expect(result.output).toContain("ref/path boundary")
    expect(result.output).toContain('"endpoint":"repos/o/r/git/matching-refs/heads/feature"')
    expect(result.output).toContain('"endpoint":"repos/o/r/git/matching-refs/tags/feature"')
    expect(result.output).not.toContain('"endpoint":"repos/o/r/contents/')
    const route = classifyGitHubFetch("https://raw.githubusercontent.com/o/r/feature/big-change/src/mod.rs", "text")!
    expect(classifyGithub(JSON.parse(route.example.slice("github(".length, -1))).access).toBe("read")
  })

  it.instance("returns successful guidance without permission or outbound fetch", () =>
    Effect.gen(function* () {
      const info = yield* WebFetchTool
      const tool = yield* info.init()
      let asked = 0
      const result = yield* tool.execute(
        { url: raw, format: "text" },
        {
          ...githubContext,
          ask: () =>
            Effect.sync(() => {
              asked++
            }),
        },
      )
      expect(asked).toBe(0)
      expect("contentFetched" in result.metadata && result.metadata.contentFetched).toBe(false)
      expect(result.output).toContain("Recommended github arguments:")
      expect(result.attachments).toBeUndefined()
    }),
  )

  it.instance("does not redirect a fetch toward absent or denied capabilities", () =>
    Effect.gen(function* () {
      const info = yield* WebFetchTool
      const tool = yield* info.init()
      const contexts: Tool.Context[] = [
        ctx,
        { ...githubContext, captureCapabilities: () => Effect.succeed({ generation: "missing", entries: [] }) },
        {
          ...githubContext,
          permissionRuleset: [
            { permission: "*", pattern: "*", action: "allow" },
            { permission: "github", pattern: "*", action: "deny" },
          ],
        },
        {
          ...githubContext,
          permissionRuleset: [
            { permission: "*", pattern: "*", action: "allow" },
            { permission: "tool", pattern: "*", action: "deny" },
          ],
        },
      ]
      for (const context of contexts) {
        let asked = 0
        const exit = yield* Effect.exit(tool.execute({ url: raw, format: "text" }, {
          ...context,
          ask: () => Effect.sync(() => {
            asked++
            throw new Error("test: permission gate reached")
          }),
        }))
        expect(asked).toBe(1)
        expect(Exit.isFailure(exit)).toBe(true)
      }
    }),
  )

  it.instance("forceWeb bypasses the advisory and reaches the ordinary webfetch permission gate", () =>
    Effect.gen(function* () {
      const info = yield* WebFetchTool
      const tool = yield* info.init()
      let asked = 0
      const exit = yield* Effect.exit(
        tool.execute(
          { url: raw, format: "text", forceWeb: true },
          {
            ...githubContext,
            ask: () =>
              Effect.gen(function* () {
                asked++
                return yield* Effect.die(new Error("test: permission gate reached"))
              }),
          },
        ),
      )
      expect(asked).toBe(1)
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  )
})
