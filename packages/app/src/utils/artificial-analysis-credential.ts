import type { ForkServer } from "./fork-client"
import { authTokenFromCredentials } from "./server"

export type ArtificialAnalysisKeySource = "none" | "environment" | "saved" | "credential"
export type ArtificialAnalysisKeyStatus = {
  configured: boolean
  saved: boolean
  source: ArtificialAnalysisKeySource
}

const path = "/experimental/artificial-analysis-credential"
const sources = new Set<ArtificialAnalysisKeySource>(["none", "environment", "saved", "credential"])

export function parseArtificialAnalysisKeyStatus(input: unknown): ArtificialAnalysisKeyStatus | undefined {
  if (!input || typeof input !== "object") return
  const row = input as Record<string, unknown>
  if (typeof row.configured !== "boolean" || typeof row.saved !== "boolean") return
  if (!sources.has(row.source as ArtificialAnalysisKeySource)) return
  if (row.source === "none" && row.configured) return
  if (row.source !== "none" && !row.configured) return
  return {
    configured: row.configured,
    saved: row.saved,
    source: row.source as ArtificialAnalysisKeySource,
  }
}

export class ArtificialAnalysisKeyRequestError extends Error {
  constructor(readonly httpStatus: number) {
    super(
      httpStatus === 404 || httpStatus === 405
        ? "This OpenFork server does not support in-app Artificial Analysis credentials. Update its backend."
        : httpStatus === 400
          ? "Please enter a valid Artificial Analysis API key."
          : "Could not update Artificial Analysis credentials. Check the server connection and try again.",
    )
    this.name = "ArtificialAnalysisKeyRequestError"
  }
}

/**
 * Only an authenticated OpenFork backend receives the key. The renderer never
 * persists it, echoes it, or talks directly to Artificial Analysis.
 */
export async function artificialAnalysisKeyRequest(
  server: Pick<ForkServer, "url" | "username" | "password">,
  action: "status" | "save" | "remove",
  options: { key?: string; transport?: typeof fetch } = {},
): Promise<ArtificialAnalysisKeyStatus> {
  const target = new URL(server.url)
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname.toLowerCase())
  if (target.protocol !== "https:" && !(target.protocol === "http:" && loopback)) {
    throw new Error("Saving API keys requires HTTPS, except when connecting directly to localhost.")
  }
  const method = action === "save" ? "PUT" : action === "remove" ? "DELETE" : "GET"
  const headers: Record<string, string> = { Accept: "application/json" }
  if (server.password) {
    headers.Authorization = `Basic ${authTokenFromCredentials({ username: server.username, password: server.password })}`
  }
  if (action === "save") headers["Content-Type"] = "application/json"
  const response = await (options.transport ?? fetch)(`${server.url.replace(/\/$/, "")}${path}`, {
    method,
    headers,
    body: action === "save" ? JSON.stringify({ key: options.key ?? "" }) : undefined,
    signal: AbortSignal.timeout(15_000),
    cache: "no-store",
  })
  if (!response.ok) throw new ArtificialAnalysisKeyRequestError(response.status)
  const result = parseArtificialAnalysisKeyStatus(await response.json())
  if (!result) throw new Error("The OpenFork backend returned an invalid Artificial Analysis status.")
  return result
}
