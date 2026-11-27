/**
 * Read-only projection of the upstream Console /api/v2/config wire contract.
 *
 * V2's integration document owns policy and connection semantics that V1 does
 * not implement. Never reinterpret these as an ambient V1 Config.Info: remote
 * command/plugin/environment changes would cross OpenFork's local authority
 * boundary. A nonempty remote policy set is therefore a hard failure, rather
 * than granting model access while silently discarding a denial.
 */
export interface ConsoleV2Variant {
  readonly id: string
  readonly settings?: Readonly<Record<string, unknown>>
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: Readonly<Record<string, unknown>>
}

export interface ConsoleV2Model {
  readonly modelID?: string
  readonly name?: string
  readonly family?: string
  readonly type?: string
  readonly releaseDate?: string
  readonly package?: string
  readonly disabled?: boolean
  readonly settings?: Readonly<Record<string, unknown>>
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: Readonly<Record<string, unknown>>
  readonly cost?: unknown
  readonly limit?: Readonly<Record<string, unknown>>
  readonly capabilities?: Readonly<Record<string, unknown>>
  readonly variants?: ReadonlyArray<ConsoleV2Variant>
}

export interface ConsoleV2Provider {
  readonly name?: string
  readonly canonical?: string
  readonly package?: string
  readonly settings?: Readonly<Record<string, unknown>>
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: Readonly<Record<string, unknown>>
  readonly models?: Readonly<Record<string, ConsoleV2Model>>
}

export interface ConsoleV2Config extends Record<string, unknown> {
  readonly format: "console-v2"
  readonly providers: Readonly<Record<string, ConsoleV2Provider>>
}

const sensitive = new Set([
  "apikey",
  "authtoken",
  "accesstoken",
  "refreshtoken",
  "token",
  "secret",
  "password",
  "authorization",
  "proxyauthorization",
  "xapikey",
  "credential",
  "credentials",
])

function record(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`OpenCode Console v2 ${name} must be an object`)
  }
  return value as Record<string, unknown>
}

function field(value: unknown, name: string): Record<string, unknown> | undefined {
  return value === undefined ? undefined : record(value, name)
}

function name(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string" || !value.trim())
    throw new Error(`OpenCode Console v2 ${path} must be a nonempty string`)
  return value
}

function key(value: string) {
  // Avoid prototype poisoning, URL fragments, or selecting a model with an
  // account-suffix through a remotely supplied provider/config key.
  if (!value || value === "__proto__" || value === "prototype" || value === "constructor") {
    throw new Error("OpenCode Console v2 contains an invalid model or provider key")
  }
}

/** Mirror upstream's withoutCredentials while additionally dropping nested
 * auth headers and provider fields before storing the account snapshot.
 */
function clean(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(clean)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value).flatMap(([entry, child]) =>
      sensitive.has(entry.replaceAll(/[-_]/g, "").toLowerCase()) ? [] : [[entry, clean(child)]],
    ),
  )
}

function overlay(value: unknown, path: string): Record<string, unknown> | undefined {
  const result = field(value, path)
  return result ? (clean(result) as Record<string, unknown>) : undefined
}

function headers(value: unknown, path: string): Record<string, string> | undefined {
  const result = overlay(value, path)
  if (!result) return undefined
  if (Object.values(result).some((item) => typeof item !== "string")) {
    throw new Error(`OpenCode Console v2 ${path} must contain string headers`)
  }
  return result as Record<string, string>
}

function variants(value: unknown, path: string): ConsoleV2Variant[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error(`OpenCode Console v2 ${path} must be an array`)
  const seen = new Set<string>()
  return value.map((entry, index) => {
    const raw = record(entry, `${path}[${index}]`)
    const id = name(raw.id, `${path}[${index}].id`)
    if (!id || seen.has(id)) throw new Error(`OpenCode Console v2 ${path} has missing/duplicate variant id`)
    key(id)
    seen.add(id)
    const settings = overlay(raw.settings, `${path}.settings`)
    const requestHeaders = headers(raw.headers, `${path}.headers`)
    const body = overlay(raw.body, `${path}.body`)
    return {
      id,
      ...(settings ? { settings } : {}),
      ...(requestHeaders ? { headers: requestHeaders } : {}),
      ...(body ? { body } : {}),
    }
  })
}

function model(value: unknown, path: string): ConsoleV2Model {
  const raw = record(value, path)
  if (raw.disabled !== undefined && typeof raw.disabled !== "boolean") {
    throw new Error(`OpenCode Console v2 ${path}.disabled must be boolean`)
  }
  const cost = raw.cost === undefined ? undefined : clean(raw.cost)
  const modelID = name(raw.modelID, `${path}.modelID`)
  const modelName = name(raw.name, `${path}.name`)
  const family = name(raw.family, `${path}.family`)
  const type = name(raw.type, `${path}.type`)
  const releaseDate = name(raw.releaseDate, `${path}.releaseDate`)
  const modelPackage = name(raw.package, `${path}.package`)
  const settings = overlay(raw.settings, `${path}.settings`)
  const requestHeaders = headers(raw.headers, `${path}.headers`)
  const body = overlay(raw.body, `${path}.body`)
  const limit = overlay(raw.limit, `${path}.limit`)
  const capabilities = overlay(raw.capabilities, `${path}.capabilities`)
  const choices = variants(raw.variants, `${path}.variants`)
  return {
    ...(modelID ? { modelID } : {}),
    ...(modelName ? { name: modelName } : {}),
    ...(family ? { family } : {}),
    ...(type ? { type } : {}),
    ...(releaseDate ? { releaseDate } : {}),
    ...(modelPackage ? { package: modelPackage } : {}),
    ...(raw.disabled === undefined ? {} : { disabled: raw.disabled }),
    ...(settings ? { settings } : {}),
    ...(requestHeaders ? { headers: requestHeaders } : {}),
    ...(body ? { body } : {}),
    ...(cost === undefined ? {} : { cost }),
    ...(limit ? { limit } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(choices ? { variants: choices } : {}),
  }
}

/**
 * Only account-scoped provider descriptors are retained. V1 is not permitted
 * to discard Console policy denials then authorize inference, and it does not
 * import remote MCP commands, plugins, web search or agent setup.
 */
export function parseConsoleV2(input: unknown): ConsoleV2Config {
  const raw = record(input, "config")
  if (Object.hasOwn(raw, "config")) {
    throw new Error("OpenCode Console v2 endpoint returned a legacy config payload")
  }
  if (raw.policies !== undefined) {
    if (!Array.isArray(raw.policies)) throw new Error("OpenCode Console v2 policies must be an array")
    if (raw.policies.length) {
      throw new Error("OpenCode Console v2 policies cannot be safely enforced by the V1 account adapter")
    }
  }
  const entries = field(raw.providers, "providers") ?? {}
  const providers: Record<string, ConsoleV2Provider> = Object.create(null)
  for (const [providerID, value] of Object.entries(entries)) {
    key(providerID)
    const item = record(value, `provider ${providerID}`)
    const providerName = name(item.name, `provider ${providerID}.name`)
    const canonical = name(item.canonical, `provider ${providerID}.canonical`)
    const providerPackage = name(item.package, `provider ${providerID}.package`)
    const settings = overlay(item.settings, `provider ${providerID}.settings`)
    const requestHeaders = headers(item.headers, `provider ${providerID}.headers`)
    const body = overlay(item.body, `provider ${providerID}.body`)
    const models: Record<string, ConsoleV2Model> = Object.create(null)
    for (const [modelID, spec] of Object.entries(field(item.models, `provider ${providerID}.models`) ?? {})) {
      key(modelID)
      const mapped = model(spec, `provider ${providerID}.model ${modelID}`)
      if (!mapped.disabled) models[modelID] = mapped
    }
    providers[providerID] = {
      ...(providerName ? { name: providerName } : {}),
      ...(canonical ? { canonical } : {}),
      ...(providerPackage ? { package: providerPackage } : {}),
      ...(settings ? { settings } : {}),
      ...(requestHeaders ? { headers: requestHeaders } : {}),
      ...(body ? { body } : {}),
      models,
    }
  }
  return { format: "console-v2", providers }
}

export function isConsoleV2Config(input: unknown): input is ConsoleV2Config {
  return (
    !!input &&
    typeof input === "object" &&
    "format" in input &&
    input.format === "console-v2" &&
    "providers" in input &&
    !!input.providers &&
    typeof input.providers === "object" &&
    !Array.isArray(input.providers)
  )
}
