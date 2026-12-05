/**
 * WebMCP browser-native consumer for the existing authorized BrowserHost route.
 *
 * Source of truth: W3C WebMCP Community Group draft (2026-11-02), §4.2.
 * This is an in-page consumer of document.modelContext, not a new MCP transport.
 * Chrome and the Electron guest use this SAME expression in the MAIN world.
 * Page tools and their descriptions/results are untrusted. Only the top-level
 * document's tools are exposed; iframe and cross-origin access is not granted.
 *
 * Security/certainty:
 *   - enumerate before invoking, use RegisteredTool (not arbitrary JS strings);
 *   - descriptor fingerprint detects changed metadata between observation
 *     and call; this is NOT authentication and does not validate page code;
 *     the host fences Electron CDP loaderId / Chrome scripting documentId;
 *   - no page globals or instrumentation are installed;
 *   - returns an "executionMayHaveOccurred" receipt on ambiguous errors;
 *   - no automatic retries of page-side effects.
 */
export interface WebMcpCall {
  name: string
  signature: string
  input: Record<string, unknown>
}

export const WEBMCP_MAX_TOOLS = 32
export const WEBMCP_MAX_SCHEMA_CHARS = 8192
export const WEBMCP_MAX_INPUT_CHARS = 16384
export const WEBMCP_MAX_OUTPUT_CHARS = 48000

/** Self-contained MAIN-world function used in Chrome scripting AND Electron CDP. */
export async function inPageWebMcp(request: WebMcpCall | null) {
  const location = globalThis.location
  const origin = location.origin
  const url = location.href
  const context = (globalThis.document as Document & {
    modelContext?: {
      getTools(): Promise<unknown[]>
      executeTool(tool: unknown, input: unknown): Promise<string>
    }
  }).modelContext
  const unavailable = {
    supported: false,
    origin,
    url,
    tools: [] as unknown[],
    total: 0,
    truncated: false,
    ...(request ? {
      status: "unsupported",
      executionMayHaveOccurred: false,
      output: "This tab does not expose the WebMCP document.modelContext API. Enable WebMCP in the installed browser and reload the site.",
    } : {}),
  }
  if (!context || typeof context.getTools !== "function" || typeof context.executeTool !== "function") {
    return unavailable
  }
  const schemaMax = 8192
  const maxTools = 32
  const utf8Bytes = (value: string) => new TextEncoder().encode(value).byteLength
  const hash = (value: string) => {
    let result = 2166136261
    for (let i = 0; i < value.length; i++) result = Math.imul(result ^ value.charCodeAt(i), 16777619) >>> 0
    return result.toString(16).padStart(8, "0") + "-" + value.length
  }
  try {
    const raw = await context.getTools()
    if (!Array.isArray(raw)) throw new Error("WebMCP getTools returned an invalid registry")
    const found: Array<{ raw: unknown; name: string; title?: string; description: string; inputSchema: unknown; outputSchema?: unknown; signature: string; legacyStringInput: boolean; annotations?: Record<string, boolean> }> = []
    let total = 0
    for (const candidate of raw.slice(0, 256)) {
      if (!candidate || typeof candidate !== "object") continue
      const tool = candidate as {
        window?: Window; origin?: string; name?: unknown; title?: unknown; description?: unknown;
        inputSchema?: unknown; outputSchema?: unknown; annotations?: Record<string, unknown>
      }
      // getTools may include same-origin descendants. Do not assume the page
      // has consented to exposing them to an external agent.
      if (tool.window !== globalThis.window || tool.origin !== origin) continue
      if (typeof tool.name !== "string" || !tool.name.trim() || tool.name.length > 128 ||
          typeof tool.description !== "string" || tool.description.length > 4096) continue
      // Chrome 149-154 exposed JSON-encoded schema strings; current WebMCP
      // returns JSON objects. Parse the old shape only after bounding it.
      const legacyStringInput = typeof tool.inputSchema === "string"
      let schema = tool.inputSchema ?? { type: "object", properties: {} }
      let serialized: string
      try {
        if (legacyStringInput) {
          if (utf8Bytes(schema as string) > schemaMax) continue
          schema = JSON.parse(schema as string)
        }
        serialized = JSON.stringify(schema)
      } catch { continue }
      if (!serialized || utf8Bytes(serialized) > schemaMax) continue
      // Materialize JSON, never return exotic page-owned objects/getters.
      schema = JSON.parse(serialized)
      const title = typeof tool.title === "string" && tool.title.length <= 256 ? tool.title : undefined
      let outputSchema: unknown
      if (tool.outputSchema !== undefined && tool.outputSchema !== null) {
        try {
          let rawOutput = tool.outputSchema
          if (typeof rawOutput === "string") {
            if (utf8Bytes(rawOutput) > schemaMax) continue
            rawOutput = JSON.parse(rawOutput)
          }
          const outputText = JSON.stringify(rawOutput)
          if (!outputText || utf8Bytes(outputText) > schemaMax) continue
          outputSchema = JSON.parse(outputText)
        } catch { continue }
      }
      const annotations: Record<string, boolean> = {}
      for (const field of ["readOnlyHint", "consequentialHint", "untrustedContentHint", "debugging"]) {
        if (typeof tool.annotations?.[field] === "boolean") annotations[field] = tool.annotations[field] as boolean
      }
      const signature = "wm1-" + hash(JSON.stringify([
        tool.name, title, tool.description, schema, outputSchema, annotations,
      ]))
      total++
      found.push({
        raw: tool,
        name: tool.name,
        ...(title !== undefined ? { title } : {}),
        description: tool.description,
        inputSchema: schema,
        ...(outputSchema !== undefined ? { outputSchema } : {}),
        signature,
        legacyStringInput,
        ...(Object.keys(annotations).length ? { annotations } : {}),
      })
    }
    if (request) {
      const matches = found.filter(t => t.name === request.name)
      if (matches.length !== 1 || matches[0]!.signature !== request.signature) {
        return {
          supported: true, origin, url,
          status: "stale-tool", executionMayHaveOccurred: false,
          output: "The WebMCP tool registration changed or disappeared. List the tools again and obtain a fresh signature.",
        }
      }
      // The callback can submit a form, purchase, delete or navigate; its
      // readOnlyHint is NOT authorization. The host must authorize this call
      // independently before evaluating this expression.
      try {
        const value = await context.executeTool(matches[0]!.raw,
          matches[0]!.legacyStringInput ? JSON.stringify(request.input) : request.input)
        const output = typeof value === "string" ? value : JSON.stringify(value)
        if (typeof output !== "string" || utf8Bytes(output) > 48000) {
          return {
            supported: true, origin, url, status: "result-too-large",
            executionMayHaveOccurred: true,
            output: "The website tool returned more than 48,000 characters; the action may already have executed. Inspect the page before any retry.",
          }
        }
        return {
          supported: true, origin, url, status: "returned",
          executionMayHaveOccurred: true, output,
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          supported: true, origin, url, status: "execution-error",
          executionMayHaveOccurred: true,
          output: "Website tool failed or was interrupted: " + message.slice(0, 1200) +
            ". The action might already have executed; inspect the page before retrying.",
        }
      }
    }
    const visible: Array<{ name: string; title?: string; description: string; inputSchema: unknown; outputSchema?: unknown; signature: string; annotations?: Record<string, boolean> }> = []
    let bytes = 38_000 // transport JSON + origin + tab identity must stay under 64 KiB
    for (const { name, title, description, inputSchema, outputSchema, signature, annotations } of found.slice(0, maxTools)) {
      const descriptor = { name, ...(title !== undefined ? { title } : {}),
        description, inputSchema, ...(outputSchema !== undefined ? { outputSchema } : {}), signature,
        ...(annotations ? { annotations } : {}),
      }
      const size = utf8Bytes(JSON.stringify(descriptor))
      if (size > bytes) break
      visible.push(descriptor)
      bytes -= size
    }
    return {
      supported: true, origin, url,
      tools: visible, total,
      truncated: total > visible.length || raw.length > 256,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      supported: true, origin, url,
      ...(request ? {
        status: "registry-error", executionMayHaveOccurred: false,
        output: "WebMCP tool discovery failed: " + message.slice(0, 1000),
      } : { tools: [], total: 0, truncated: false, error: message.slice(0, 1000) }),
    }
  }
}

export function webMcpExpression(request: WebMcpCall | null = null): string {
  if (request) {
    if (!request.name || request.name.length > 128 ||
        !/^wm1-[0-9a-f]{8}-\d{1,6}$/.test(request.signature) ||
        request.input === null || typeof request.input !== "object" || Array.isArray(request.input)) {
      throw new Error("Invalid WebMCP call metadata or JSON object input")
    }
    const serialized = JSON.stringify(request.input)
    if (!serialized || new TextEncoder().encode(serialized).byteLength > WEBMCP_MAX_INPUT_CHARS)
      throw new Error("WebMCP input exceeds the 16 KiB limit")
  }
  // Use serialization, not string interpolation of JavaScript authored by a
  // website or agent. Nothing is evaluated before the host's browser grant.
  return "(" + inPageWebMcp.toString() + ")(" + JSON.stringify(request) + ")"
}
