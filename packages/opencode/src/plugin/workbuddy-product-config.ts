/**
 * WorkBuddy 5.9.4 / @genie/agent-cli 2.165.0 product composition.
 *
 * CloudProductProvider supplies the global product model set and CLI agent
 * allowlist. ModelsProductProvider adds enterprise model overrides with
 * SmartMerge, and adds models tagged "chat" to agent model lists.
 *
 * Preserve the global allowlist; an enterprise model without the chat tag
 * cannot become an independently selectable model by accident. Existing
 * globally CLI-eligible IDs may receive enterprise metadata overrides.
 * No credentials, network access, installed ASAR reads, or mutable inputs.
 */
type RecordValue = Record<string, unknown>
const record = (value: unknown): value is RecordValue =>
  !!value && typeof value === "object" && !Array.isArray(value)

const modelID = (value: unknown): string | undefined => {
  if (!record(value)) return undefined
  const id = value.id ?? value.modelId
  return typeof id === "string" && id.trim() ? id : undefined
}

export function mergeWorkBuddyProductPayload(globalPayload: unknown, enterprisePayload: unknown): unknown {
  const globalData = record(globalPayload) && record(globalPayload.data) ? globalPayload.data : undefined
  const agents = Array.isArray(globalData?.agents) ? globalData.agents : []
  const cliIndex = agents.findIndex((agent) => record(agent) && agent.name === "cli" && Array.isArray(agent.models))
  const cli = cliIndex < 0 ? undefined : agents[cliIndex] as RecordValue
  const declaredIDs = Array.isArray(cli?.models)
    ? (cli.models as unknown[]).map((entry) =>
        typeof entry === "string" ? entry : modelID(entry))
      .filter((id): id is string => typeof id === "string" && !!id.trim())
    : []
  // A malformed global product config is not a reason to expose its universe
  // or borrow its promotions into an otherwise unrelated enterprise model.
  const globalValid = !!cli && Array.isArray(globalData?.models) && declaredIDs.length > 0
  const baseModels: RecordValue[] = globalValid
    ? (globalData!.models as unknown[]).filter(record).map((model) => ({ ...model }))
    : []
  const globalAllowed = new Set<string>(globalValid ? declaredIDs : [])
  const rawEnterprise = record(enterprisePayload) && Array.isArray(enterprisePayload.data)
    ? enterprisePayload.data
    : []
  const index = new Map<string, number>()
  for (let i = 0; i < baseModels.length; i++) {
    const id = modelID(baseModels[i])
    if (id) index.set(id, i)
  }
  for (const candidate of rawEnterprise) {
    const id = modelID(candidate)
    if (!id || !record(candidate)) continue
    const chat = Array.isArray(candidate.tags) && candidate.tags.includes("chat")
    const previous = index.get(id)
    if (previous === undefined && !chat) continue
    if (previous !== undefined) {
      baseModels[previous] = { ...baseModels[previous], ...candidate, id }
    } else {
      index.set(id, baseModels.length)
      baseModels.push({ ...candidate, id })
    }
    if (chat) globalAllowed.add(id)
  }
  // The global allowlist never expands merely because enterprise returned
  // another model; only an explicit chat tag adds eligibility.
  if (!globalAllowed.size || !baseModels.length) return null
  const resolvedAgents = globalValid
    ? agents.map((agent, i) => i === cliIndex ? { ...cli!, models: [...globalAllowed] } : agent)
    : [{ name: "cli", models: [...globalAllowed] }]
  return {
    data: {
      ...(globalValid ? globalData : {}),
      models: baseModels,
      agents: resolvedAgents,
    },
  }
}
