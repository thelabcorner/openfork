import { Effect, Option } from "effect"
import { DEFAULT_SERVER } from "@opencode-ai/core/plugin/provider/opencode-console"
import type { Interface as AccountInterface } from "@/account/account"
import type { Interface as AccountRepoInterface } from "@/account/repo"
import type { ConsoleGoAccountSource } from "./opencode-go"

/**
 * Adapt the V1 selected Console account to the quota reader without
 * conflating legacy auth.json aliases, credential vaults, or OAuth accountId
 * strings with a verified organization selection.
 */
export function consoleGoAccountSource(
  accounts: Pick<AccountInterface, "activeOrg" | "token">,
  repo: Pick<AccountRepoInterface, "active">,
): ConsoleGoAccountSource {
  return {
    // Provider listing must not refresh a token or issue a network org read.
    configured: () =>
      repo.active().pipe(Effect.map((selected) => Option.isSome(selected) && selected.value.active_org_id !== null)),
    current: () =>
      Effect.gen(function* () {
        const selected = yield* repo.active()
        if (Option.isNone(selected) || !selected.value.active_org_id) return undefined
        // Only the canonical upstream Console grants access to this official
        // endpoint. Never forward a custom-server bearer to opencode.ai.
        if (selected.value.url !== DEFAULT_SERVER) return undefined

        // The account service verifies the chosen org via the real Console
        // organization list; the selected label itself is not proof.
        const verified = yield* accounts.activeOrg()
        if (Option.isNone(verified)) return undefined
        if (
          verified.value.account.id !== selected.value.id ||
          verified.value.org.id !== selected.value.active_org_id
        ) return undefined

        const token = yield* accounts.token(selected.value.id)
        if (Option.isNone(token) || !token.value) return undefined

        // Token refresh and org verification can race with an interactive
        // selection switch. Re-read durable selection before using the token.
        const current = yield* repo.active()
        if (
          Option.isNone(current) ||
          current.value.id !== selected.value.id ||
          current.value.active_org_id !== selected.value.active_org_id ||
          current.value.url !== selected.value.url
        ) return undefined

        return {
          accountID: selected.value.id,
          orgID: selected.value.active_org_id,
          accessToken: token.value,
          server: selected.value.url,
        }
      }),
  }
}
