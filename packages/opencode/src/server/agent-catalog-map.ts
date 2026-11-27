import * as AgentCatalog from "@opencode-ai/core/agent/catalog"

/**
 * One process-scoped Tier-2 agent catalog map.
 *
 * The agent catalog route and durable Session admission both need the resolved
 * location agent catalog, but they are separate HttpApi route groups in the
 * same `HttpApiApp` graph. Creating `AgentCatalog.buildMap()` twice retained a
 * second catalog per project (memory and consistency cost) and meant only one
 * group observed a given cached catalog.
 *
 * Both groups provide this exact layer value, so Effect's memoization builds
 * one `LayerMap` for the whole process. Its lifetime is the server route graph
 * (not a request, Session, workspace Instance, or execution runtime), and the
 * map is keyed by canonical directory + workspace + config revision, so one
 * owner cannot leak a catalog across projects or workspaces.
 *
 * A host that runs another Tier-2 consumer in the same app graph (for example
 * the ACP directory catalog) can provide this layer too and share the same
 * catalog/revision fence instead of creating a private map.
 */
export const agentCatalogMap = AgentCatalog.buildMap()
