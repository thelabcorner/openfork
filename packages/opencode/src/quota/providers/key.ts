import { Effect, Option } from "effect"
import type { Auth } from "@/auth"

function authKeyFor(info: Auth.Info): string | undefined {
  if (info.type === "api") return info.key
  if (info.type === "oauth") return info.access
  if (info.type === "wellknown") return info.token
  return undefined
}

/**
 * Resolves the first usable bearer key among auth.json alias entries,
 * mirroring OpenChamber's normalizeAuthEntry key/token fallback: api key,
 * oauth access token, or wellknown token, in that order per entry.
 */
export const authKey = (
  auth: Auth.Interface,
  aliases: readonly string[],
  options: { readonly excludeOAuth?: boolean } = {},
) =>
  Effect.gen(function* () {
    for (const alias of aliases) {
      const result = yield* Effect.option(auth.get(alias))
      const info = Option.getOrUndefined(result)
      if (info === undefined) continue
      // A Console OAuth access token belongs to an organization-scoped
      // Console endpoint, not to the legacy Go API-key usage URL. Other
      // providers still accept their OAuth token unless they opt out.
      if (options.excludeOAuth && info.type === "oauth") continue
      const key = authKeyFor(info)
      if (key !== undefined && key !== "") {
        // V2 stores selected Console organization as metadata.orgID. Only
        // explicitly attached organization evidence may scope a usage read.
        // OAuth accountId and vault/storage aliases are NOT workspace IDs.
        const workspaceID = info.type === "api" ? info.metadata?.orgID : undefined
        return { id: alias, key, ...(workspaceID === undefined ? {} : { workspaceID }) }
      }
    }
    return undefined
  })
