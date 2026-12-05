import type { PromptModel } from "@/context/prompt-state"

/** A one-shot picker choice must keep provider, variant and account route intact. */
export function titleModelRefFromSelection(model: PromptModel) {
  return {
    providerID: model.providerID,
    id: model.modelID,
    ...(model.variant ? { variant: model.variant } : {}),
    ...(model.routeIntent ? { routeIntent: model.routeIntent } : {}),
  }
}
