/**
 * The server owns whether a child Session can receive human turns. A parentID
 * alone is not a read-only classification: ordinary Task subagents may accept
 * direct prompts while host-owned special Sessions remain protected.
 */
export type PromptSessionCapability = {
  readonly parentID?: string
  readonly humanInterjection?: boolean
}

export function isInteractiveChildSession(session: PromptSessionCapability | undefined) {
  return !!session?.parentID && session.humanInterjection === true
}

export function canComposeSession(session: PromptSessionCapability | undefined, pendingRequest: boolean) {
  return (!session?.parentID || isInteractiveChildSession(session)) && !pendingRequest
}

/**
 * Unlike an ordinary root prompt, a Task-child user prompt must not inherit
 * the terminal's unrelated primary-agent model/account selection. Omitting
 * model and variant lets the authenticated backend bind the child's durable
 * Task capability, including its original provider route.
 */
export function promptRequestIdentity<Model extends { providerID: string; modelID: string }>(input: {
  readonly session?: PromptSessionCapability & { readonly agent?: string }
  readonly agent?: string
  readonly model?: Model
  readonly variant?: string
}) {
  if (isInteractiveChildSession(input.session)) return { agent: input.session?.agent }
  return {
    ...(input.model ? { ...input.model, model: input.model, variant: input.variant } : {}),
    agent: input.agent,
  }
}
