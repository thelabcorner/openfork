// API billing modes can be projected as model rows, but the ChatGPT Codex
// subscription endpoint rejects the API's flex service tier.
export function codexModels<T extends { options: Record<string, unknown> }>(models: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(models).filter(([, model]) => model.options.serviceTier !== "flex"))
}
