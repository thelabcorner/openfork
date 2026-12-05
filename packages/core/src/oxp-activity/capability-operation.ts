/**
 * Presentation-only structural discriminants. This is not validation or
 * authorization. Never copy URLs, selectors, queries, code, prompts, or
 * external MCP arguments into the eager timeline via this projection.
 */
const operations: Readonly<Record<string, readonly string[]>> = {
  browser: [
    "observe", "batch", "status", "open", "claim", "release", "navigate", "resize",
    "set_appearance", "snapshot", "screenshot", "visual_capture", "visual_diff",
    "visual_record", "visual_history", "visual_artifact", "click", "type", "press",
    "scroll", "evaluate", "webmcp_list", "webmcp_call", "wait_for", "recording_start",
    "recording_stop", "close", "query", "highlight", "annotate", "profiler_start",
    "profiler_stop", "react_inspect", "open_devtools", "extensions_list",
  ],
  archive: ["list", "extract", "read", "create"],
  pdf: ["inspect", "outline", "read", "search", "render"],
  git: ["help", "status", "summary", "diff", "log", "show", "stage", "unstage", "restore", "commit", "shell"],
  json: ["validate", "scaffold", "query", "search", "schema", "format", "patch", "diff", "stats"],
  lsp: ["goToDefinition", "findReferences", "hover", "documentSymbol", "workspaceSymbol", "goToImplementation", "prepareCallHierarchy", "incomingCalls", "outgoingCalls"],
  memory: ["map", "search", "open", "get", "timeline", "remember", "forget"],
  sqlite: ["tables", "schema", "query", "run", "explain", "export"],
  sympy: ["simplify", "expand", "factor", "solve", "diff", "integrate", "limit", "series", "evalf", "nroots", "factorint", "primefactors", "gcd", "lcm", "apart", "together", "trigsimp", "cancel"],
  refactor: ["resolveSymbol", "findReferences", "renameSymbol", "organizeImports", "updateImportSource", "moveFileUpdateImports", "preview"],
  skill: ["load", "list", "search"],
  symbols: ["search", "outline", "usages"],
  test: ["run", "list"],
  typecheck: ["file", "files", "folder", "changed", "bottomUp", "full", "explain"],
  models: ["list", "get", "providers"],
  usage: ["context", "totals", "breakdown", "timeline", "maintenance", "profile", "workload", "summary", "oxpContext"],
  web: ["fetch", "search", "providers"],
  ofxp: ["status", "peers", "roots", "list", "describe", "call", "receipt"],
  ofxp_setup: ["enable", "discover", "pair", "pairings", "cancel_pairing"],
  "mcp.manage": ["status", "list", "activate", "release", "deactivate"],
  "file.transfer": ["save_chatgpt_file", "upload_openai_file", "download_openai_file", "get_openai_file", "list_openai_files"],
  "runtime.refresh": ["refresh", "accept", "rollback"],
  project: ["snapshot", "summary", "structure", "recent", "toolchain"],
  schedule: ["list", "get", "update", "remove", "set_enabled", "runs", "inbox", "unread_count", "acknowledge", "run_now", "preview", "agenda"],
  "schedule.create": ["create"],
  read: ["read", "tail", "grep", "outline", "around"],
  process: ["start", "list", "status", "poll", "write", "wait", "kill", "remove"],
  openfork_worker: ["model_policy", "model_catalog", "agent_catalog", "set_default_model", "clear_default_model", "set_default_agent", "clear_default_agent", "start", "list", "get", "wait", "result", "continue", "set_selection", "cancel", "batch_start", "batch_list", "batch_get", "batch_wait", "batch_cancel", "batch_continue"],
}

const operationField: Readonly<Record<string, "action" | "operation" | "mode">> = {
  browser: "operation", lsp: "operation", sympy: "operation",
  git: "mode", json: "mode", refactor: "mode", skill: "mode", typecheck: "mode",
}

const capabilitiesWithoutOperations = new Set([
  "download", "edit", "find", "patch", "write", "code", "system-one",
  "openfork_session.checkpoint", "openfork_swarm",
])

export function knownCapabilityID(value: unknown): value is string {
  return typeof value === "string" && (Object.hasOwn(operations, value) || capabilitiesWithoutOperations.has(value))
}

export function safeCapabilityOperation(capability: unknown, operation: unknown): string | undefined {
  if (typeof capability !== "string" || typeof operation !== "string" || !Object.hasOwn(operations, capability)) return
  return operations[capability]?.includes(operation) ? operation : undefined
}

export function capabilityOperation(request: unknown): string | undefined {
  if (!request || typeof request !== "object" || Array.isArray(request)) return
  const input = request as Record<string, unknown>
  if (input.action !== "call" || (input.namespace !== undefined && input.namespace !== "openfork")) return
  const capability = input.capability
  if (typeof capability !== "string" || !Object.hasOwn(operations, capability)) return
  const args = input.args
  if (!args || typeof args !== "object" || Array.isArray(args)) return
  const field = Object.hasOwn(operationField, capability) ? operationField[capability]! : "action"
  return safeCapabilityOperation(capability, (args as Record<string, unknown>)[field])
}