import { describe, expect, test } from "bun:test"
import { selectResourceURL } from "@modelcontextprotocol/sdk/client/auth.js"
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js"
import type { McpAuth } from "../../src/mcp/auth"
import { McpOAuthProvider } from "../../src/mcp/oauth-provider"

const stubAuth = {} as McpAuth.Interface

async function selected(serverUrl: string, published?: string): Promise<string | undefined> {
  const provider: OAuthClientProvider = new McpOAuthProvider(
    "scoped-resource",
    serverUrl,
    {},
    { onRedirect: async () => {} },
    stubAuth,
  )
  return (await provider.validateResourceURL?.(serverUrl, published))?.toString()
}

describe("MCP OAuth canonical protected resource selection", () => {
  test("uses configured identity without a fragment when resource metadata is absent", async () => {
    expect(await selected("https://mcp.example.com/mcp?tenant=one#local-only")).toBe(
      "https://mcp.example.com/mcp?tenant=one",
    )
  })

  test("uses the published compatible resource instead of an arbitrary configured account query", async () => {
    expect(await selected("https://mcp.example.com/mcp?tenant=one", "https://mcp.example.com/mcp")).toBe(
      "https://mcp.example.com/mcp",
    )
  })

  test("strips only an injected codemode parameter from the compatible published resource", async () => {
    expect(await selected("https://mcp.example.com/mcp", "https://mcp.example.com/mcp?codemode=false")).toBe(
      "https://mcp.example.com/mcp",
    )
    expect(
      await selected("https://mcp.example.com/mcp?tenant=one", "https://mcp.example.com/mcp?tenant=one&codemode=false"),
    ).toBe("https://mcp.example.com/mcp?tenant=one")
    expect(
      await selected("https://mcp.example.com/mcp?codemode=true", "https://mcp.example.com/mcp?codemode=false"),
    ).toBe("https://mcp.example.com/mcp?codemode=false")
  })

  test("rejects a foreign host or incompatible resource path even if published", async () => {
    for (const published of [
      "https://attacker.example.com/mcp",
      "http://mcp.example.com/mcp",
      "https://mcp.example.com/other",
      "https://mcp.example.com/mcp-evil",
    ]) {
      await expect(selected("https://mcp.example.com/mcp", published)).rejects.toThrow(/Protected resource/)
    }
  })

  test("the installed V1 MCP SDK actually uses the provider callback for the authorization resource", async () => {
    const url = "https://mcp.example.com/mcp?tenant=one"
    const provider = new McpOAuthProvider("sdk-authority", url, {}, { onRedirect: async () => {} }, stubAuth)
    const sdkResource = await selectResourceURL(new URL(url), provider, {
      resource: "https://mcp.example.com/mcp?codemode=false",
    })
    expect(sdkResource?.toString()).toBe("https://mcp.example.com/mcp")
    await expect(
      selectResourceURL(new URL(url), provider, {
        resource: "https://attacker.example.com/mcp",
      }),
    ).rejects.toThrow(/Protected resource/)
  })
})
