import { isIP } from "node:net"
import { isAllowedCorsOrigin, type CorsOptions } from "@opencode-ai/server/cors"

/**
 * CORS protects response reads, not side effects. Block browser-originated
 * mutations before any route, device token or session operation executes.
 * Native clients without Origin/Fetch-Metadata continue to use API auth.
 */
export function isAllowedMutationOrigin(input: {
  method: string
  origin?: string
  host?: string
  fetchSite?: string
  cors?: CorsOptions
}) {
  if (["GET", "HEAD", "OPTIONS"].includes(input.method.toUpperCase())) return true
  if (!input.origin) return input.fetchSite?.toLowerCase() !== "cross-site"

  // The first-party desktop protocol is an exact origin, not a prefix match.
  if (input.origin === "oc://renderer" || input.origin === "tauri://localhost")
    return isAllowedCorsOrigin(input.origin, input.cors)

  let origin: URL
  try {
    origin = new URL(input.origin)
  } catch {
    return false
  }

  // An actual browser Origin is a serialized origin, never a full URL, a
  // credential-bearing URL, a custom path or the special opaque origin "null".
  if (
    !["http:", "https:"].includes(origin.protocol) ||
    origin.origin !== input.origin ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  )
    return false

  if (isAllowedCorsOrigin(input.origin, input.cors)) return true
  if (!input.host) return false

  try {
    const bound = new URL(`http://${input.host}`)
    const host = bound.hostname.replace(/^\[|\]$/g, "")
    // A matching Host header is NOT proof of a trusted same-origin browser:
    // DNS rebinding makes both Host and Origin equal to an attacker's domain.
    // Accept same-host fallback only for numeric IPs or exact localhost.
    if ((isIP(host) === 0 && host !== "localhost") || bound.host !== origin.host) return false
    return true
  } catch {
    return false
  }
}
