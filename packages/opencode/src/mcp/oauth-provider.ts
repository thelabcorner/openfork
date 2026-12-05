import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js"
import { checkResourceAllowed, resourceUrlFromServerUrl } from "@modelcontextprotocol/sdk/shared/auth-utils.js"
import type {
  OAuthClientMetadata,
  OAuthTokens,
  OAuthClientInformation,
  OAuthClientInformationFull,
} from "@modelcontextprotocol/sdk/shared/auth.js"
import { Effect } from "effect"
import { McpAuth } from "./auth"

const OAUTH_CALLBACK_PORT = 19876
const OAUTH_CALLBACK_PATH = "/mcp/oauth/callback"

export interface McpOAuthConfig {
  clientId?: string
  clientSecret?: string
  scope?: string
  callbackPort?: number
  redirectUri?: string
}

export interface McpOAuthCallbacks {
  onRedirect: (url: URL) => void | Promise<void>
}

export class McpOAuthProvider implements OAuthClientProvider {
  /** Last credential generation read by this live transport from the exact
   * bound URL. A token refresh or invalidation cannot replace a newer saved
   * generation, even when the configured server URL has not changed.
   */
  private observedAccessToken?: string
  private observedRefreshToken?: string
  private observedScope?: string
  private observedClientId?: string
  private observedClientSecret?: string
  /** Scope requested for the current interactive OAuth exchange, if any. */
  protected authorizationScope?: string
  constructor(
    protected mcpName: string,
    protected serverUrl: string,
    protected config: McpOAuthConfig,
    private callbacks: McpOAuthCallbacks,
    protected auth: McpAuth.Interface,
  ) {}

  get redirectUrl(): string {
    if (this.config.redirectUri) {
      return this.config.redirectUri
    }
    const port = this.config.callbackPort ?? OAUTH_CALLBACK_PORT
    return `http://127.0.0.1:${port}${OAUTH_CALLBACK_PATH}`
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      redirect_uris: [this.redirectUrl],
      client_name: "OpenFork",
      client_uri: "https://github.com/thelabcorner/openfork",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: this.config.clientSecret ? "client_secret_post" : "none",
      ...(this.config.scope ? { scope: this.config.scope } : {}),
    }
  }

  /**
   * RFC 8707 resource binding follows the server's compatible published
   * protected resource, not necessarily a transport URL's query parameters.
   * Adapt upstream current's selection policy to the V1 SDK while validating
   * the published resource against the configured account's origin and path.
   */
  async validateResourceURL(_serverUrl: string | URL, resource?: string): Promise<URL> {
    const identity = resourceUrlFromServerUrl(this.serverUrl)
    if (!resource) return identity
    if (!checkResourceAllowed({ requestedResource: identity, configuredResource: resource })) {
      throw new Error(`Protected resource ${resource} does not cover the configured MCP server`)
    }
    const canonical = resourceUrlFromServerUrl(resource)
    // Upstream transports may add a connection-only ?codemode=false. Remove
    // only that injected parameter, not other published resource query values.
    if (
      canonical.origin === identity.origin &&
      canonical.pathname === identity.pathname &&
      canonical.searchParams.has("codemode") &&
      !identity.searchParams.has("codemode")
    ) {
      canonical.searchParams.delete("codemode")
    }
    return canonical
  }

  async clientInformation(): Promise<OAuthClientInformation | undefined> {
    if (this.config.clientId) {
      return {
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
      }
    }

    // Check stored client info (from dynamic registration)
    // Use getForUrl to validate credentials are for the current server URL
    const entry = await Effect.runPromise(this.auth.getForUrl(this.mcpName, this.serverUrl))
    this.observedClientId = entry?.clientInfo?.clientId
    this.observedClientSecret = entry?.clientInfo?.clientSecret
    if (entry?.clientInfo) {
      // Check if client secret has expired
      if (entry.clientInfo.clientSecretExpiresAt && entry.clientInfo.clientSecretExpiresAt < Date.now() / 1000) {
        return undefined
      }
      return {
        client_id: entry.clientInfo.clientId,
        client_secret: entry.clientInfo.clientSecret,
      }
    }

    // No client info or URL changed - will trigger dynamic registration
    return undefined
  }

  async saveClientInformation(info: OAuthClientInformationFull): Promise<void> {
    const result = await Effect.runPromise(
      this.auth.updateClientInfoForUrl(
        this.mcpName,
        {
          clientId: info.client_id,
          clientSecret: info.client_secret,
          clientIdIssuedAt: info.client_id_issued_at,
          clientSecretExpiresAt: info.client_secret_expires_at,
        },
        this.serverUrl,
        { clientId: this.observedClientId, clientSecret: this.observedClientSecret },
      ),
    )
    if (result === "url_changed")
      throw new Error("MCP authorization server URL changed before saving client registration")
    if (result === "stale") throw new Error("MCP OAuth client registration changed before saving another registration")
    // Do not advance the observed generation on a save: an older concurrent
    // SDK auth() call using this same provider may still finish afterwards.
    // The next clientInformation() read establishes a new observation.
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    // Use getForUrl to validate tokens are for the current server URL
    const entry = await Effect.runPromise(this.auth.getForUrl(this.mcpName, this.serverUrl))
    this.observedAccessToken = entry?.tokens?.accessToken
    this.observedRefreshToken = entry?.tokens?.refreshToken
    this.observedScope = entry?.tokens?.scope
    if (!entry?.tokens) return undefined

    return {
      access_token: entry.tokens.accessToken,
      token_type: "Bearer",
      refresh_token: entry.tokens.refreshToken,
      expires_in: entry.tokens.expiresAt
        ? Math.max(0, Math.floor(entry.tokens.expiresAt - Date.now() / 1000))
        : undefined,
      scope: entry.tokens.scope,
    }
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    const result = await Effect.runPromise(
      this.auth.updateTokensForUrl(
        this.mcpName,
        {
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token,
          expiresAt: tokens.expires_in ? Date.now() / 1000 + tokens.expires_in : undefined,
          // RFC 6749 section 5.1 allows omitting scope when unchanged. Keep
          // the requested grant (or last saved scope on refresh) rather than
          // silently erasing it. Donor: OpenCode V2 0081ffabb4.
          scope: tokens.scope ?? this.observedScope ?? this.authorizationScope ?? this.config.scope,
        },
        this.serverUrl,
        { accessToken: this.observedAccessToken, refreshToken: this.observedRefreshToken },
      ),
    )
    if (result === "url_changed") throw new Error("MCP authorization server URL changed before saving OAuth tokens")
    if (result === "stale") throw new Error("MCP OAuth token changed before this refresh could be saved")
    // Preserve the observation until the next tokens() read: two completed
    // refreshes from one previously observed SDK generation may not both
    // become durable. The SDK does not provide a per-request refresh identity,
    // so a newer read interleaved with an older in-flight refresh remains a
    // separate coordination concern rather than a guaranteed full mutex.
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    if (authorizationUrl.protocol !== "http:" && authorizationUrl.protocol !== "https:")
      throw new Error(
        `MCP server "${this.serverUrl}" returned a ${authorizationUrl.protocol} authorization URL; only http and https are supported`,
      )
    // A new interactive authorization supersedes any previously observed
    // grant; later refreshes inherit the saved token's actual scope instead.
    this.observedScope = undefined
    this.authorizationScope = authorizationUrl.searchParams.get("scope") ?? this.config.scope
    // Google's refresh-token grant uses access_type, not the generic
    // offline_access scope. Preserve an explicit online/offline selection.
    if (authorizationUrl.hostname === "accounts.google.com" && !authorizationUrl.searchParams.has("access_type"))
      authorizationUrl.searchParams.set("access_type", "offline")
    await this.callbacks.onRedirect(authorizationUrl)
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    await Effect.runPromise(this.auth.updateCodeVerifier(this.mcpName, codeVerifier))
  }

  async codeVerifier(): Promise<string> {
    const entry = await Effect.runPromise(this.auth.get(this.mcpName))
    if (!entry?.codeVerifier) {
      throw new Error(`No code verifier saved for MCP server: ${this.mcpName}`)
    }
    return entry.codeVerifier
  }

  async saveState(state: string): Promise<void> {
    await Effect.runPromise(this.auth.updateOAuthState(this.mcpName, state))
  }

  async state(): Promise<string> {
    const entry = await Effect.runPromise(this.auth.get(this.mcpName))
    if (entry?.oauthState) {
      return entry.oauthState
    }

    // Generate a new state if none exists — the SDK calls state() as a
    // generator, not just a reader, so we need to produce a value even when
    // startAuth() hasn't pre-saved one (e.g. during automatic auth on first
    // connect).
    const newState = Array.from(crypto.getRandomValues(new Uint8Array(32)))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
    await Effect.runPromise(this.auth.updateOAuthState(this.mcpName, newState))
    return newState
  }

  async invalidateCredentials(type: "all" | "client" | "tokens"): Promise<void> {
    await Effect.runPromise(
      this.auth.invalidateForUrl(this.mcpName, this.serverUrl, type, {
        accessToken: this.observedAccessToken,
        refreshToken: this.observedRefreshToken,
        clientId: this.observedClientId,
        clientSecret: this.observedClientSecret,
      }),
    )
    if (type === "all" || type === "tokens") {
      this.observedAccessToken = undefined
      this.observedRefreshToken = undefined
      this.observedScope = undefined
    }
    if (type === "all" || type === "client") {
      this.observedClientId = undefined
      this.observedClientSecret = undefined
    }
  }
}

export class McpOAuthPendingProvider extends McpOAuthProvider {
  private pendingClientInfo?: OAuthClientInformationFull
  private pendingTokens?: OAuthTokens

  override async clientInformation(): Promise<OAuthClientInformation | undefined> {
    if (!this.config.clientId) return this.pendingClientInfo
    return {
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
    }
  }

  override async saveClientInformation(info: OAuthClientInformationFull): Promise<void> {
    this.pendingClientInfo = info
  }

  override async tokens(): Promise<OAuthTokens | undefined> {
    return this.pendingTokens
  }

  override async saveTokens(tokens: OAuthTokens): Promise<void> {
    this.pendingTokens = tokens
  }

  override async invalidateCredentials(type: "all" | "client" | "tokens"): Promise<void> {
    if (type === "all" || type === "client") this.pendingClientInfo = undefined
    if (type === "all" || type === "tokens") this.pendingTokens = undefined
  }

  async commit(): Promise<void> {
    if (!this.pendingTokens) return
    await Effect.runPromise(
      this.auth.set(
        this.mcpName,
        {
          tokens: {
            accessToken: this.pendingTokens.access_token,
            refreshToken: this.pendingTokens.refresh_token,
            expiresAt: this.pendingTokens.expires_in ? Date.now() / 1000 + this.pendingTokens.expires_in : undefined,
            scope: this.pendingTokens.scope ?? this.authorizationScope ?? this.config.scope,
          },
          clientInfo:
            this.pendingClientInfo && !this.config.clientId
              ? {
                  clientId: this.pendingClientInfo.client_id,
                  clientSecret: this.pendingClientInfo.client_secret,
                  clientIdIssuedAt: this.pendingClientInfo.client_id_issued_at,
                  clientSecretExpiresAt: this.pendingClientInfo.client_secret_expires_at,
                }
              : undefined,
        },
        this.serverUrl,
      ),
    )
  }
}

export { OAUTH_CALLBACK_PORT, OAUTH_CALLBACK_PATH }

/**
 * Parse a redirect URI to extract port and path for the callback server.
 * Returns defaults if the URI can't be parsed.
 */
export function parseRedirectUri(redirectUri?: string): { port: number; path: string } {
  if (!redirectUri) {
    return { port: OAUTH_CALLBACK_PORT, path: OAUTH_CALLBACK_PATH }
  }

  try {
    const url = new URL(redirectUri)
    const port = url.port ? parseInt(url.port, 10) : url.protocol === "https:" ? 443 : 80
    const path = url.pathname || OAUTH_CALLBACK_PATH
    return { port, path }
  } catch {
    return { port: OAUTH_CALLBACK_PORT, path: OAUTH_CALLBACK_PATH }
  }
}
