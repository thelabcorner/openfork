/**
 * Disposable integration probe for Tier-2 agent catalog mutation invalidation.
 *
 * Run as a child process with XDG_*, OPENCODE_DB and OPENCODE_DISABLE_SHARE
 * already pointed at a throwaway root inside the repository's gitignored tmp/
 * tree (the parent test does this) so the real server can write its global
 * config without touching user state. It starts the real `Server.listen`, then:
 *   1. proves two project directories resolve only their own local agent;
 *   2. creates a Session with an explicit agent to prove durable admission and
 *      the agent route share ONE catalog (no extra catalog build);
 *   3. PUT /global/config/agent/:id, then reads /agent and /agent/summary
 *      without restarting and expects the new agent/model immediately;
 *   4. edits the agent while concurrent reads are in flight and expects every
 *      read to complete and converge on the final generation;
 *   5. deletes the agent and expects both routes to drop it.
 * Prints one JSON result object on stdout.
 */
const [, project, secondProject, portArg] = process.argv.slice(2)
if (!project || !secondProject || !portArg) {
  throw new Error("usage: agent-catalog-config-probe <root> <project> <secondProject> <port>")
}
const port = Number(portArg)
const base = `http://127.0.0.1:${port}`
const url = (pathname: string) => new URL(pathname, base)
const directoryQuery = (directory: string) => `?directory=${encodeURIComponent(directory)}`

const { Server } = await import("../../src/server/server")
const AgentCatalog = await import("@opencode-ai/core/agent/catalog")

const read = async (response: Response) => ({
  status: response.status,
  body: (await response.json().catch(() => undefined)) as any,
})

const agentListFor = async (directory: string) => {
  const result = await read(await fetch(url(`/agent${directoryQuery(directory)}`)))
  if (result.status !== 200 || !Array.isArray(result.body)) {
    throw new Error(`GET /agent failed for ${directory}: ${result.status}`)
  }
  return result.body as any[]
}

const agentList = () => agentListFor(project)

const summaryList = async () => {
  const result = await read(await fetch(url(`/agent/summary${directoryQuery(project)}`)))
  if (result.status !== 200 || !Array.isArray(result.body)) {
    throw new Error(`GET /agent/summary failed: ${result.status}`)
  }
  return result.body as any[]
}

const writeAgent = (body: unknown, method: "PUT" | "DELETE" = "PUT") =>
  fetch(url("/global/config/agent/agent-catalog-probe"), {
    method,
    headers: { "content-type": "application/json" },
    body: method === "DELETE" ? undefined : JSON.stringify(body),
  })

const server = await Server.listen({ hostname: "127.0.0.1", port })
const result: Record<string, unknown> = {}
try {
  result.before = (await agentList()).some((agent) => agent.name === "agent-catalog-probe")

  // Two-project isolation through one shared map.
  const firstAgents = await agentListFor(project)
  const secondAgents = await agentListFor(secondProject)
  result.firstProjectHasAlpha = firstAgents.some((agent) => agent.name === "project-alpha")
  result.firstProjectHasBeta = firstAgents.some((agent) => agent.name === "project-beta")
  result.secondProjectHasAlpha = secondAgents.some((agent) => agent.name === "project-alpha")
  result.secondProjectHasBeta = secondAgents.some((agent) => agent.name === "project-beta")

  // Cross-consumer measurement: /agent already built this directory's catalog.
  // The ACP directory catalog currently owns a separate map in its own file
  // (cross-owner gap); record whether its read adds a build so adopting the
  // shared `agentCatalogMap` can be verified later.
  const buildsBeforeDirectoryMetadata = AgentCatalog.diagnostics().builds
  const directoryMetadata = await read(
    await fetch(url(`/directory/metadata${directoryQuery(project)}`)),
  )
  result.directoryMetadataStatus = directoryMetadata.status
  result.directoryMetadataExtraBuilds = AgentCatalog.diagnostics().builds - buildsBeforeDirectoryMetadata

  // Shared-owner proof: the agent read already built the catalog for this
  // directory; durable Session admission for the same directory must hit it.
  const buildsAfterAgentRead = AgentCatalog.diagnostics().builds
  const session = await read(
    await fetch(url(`/session${directoryQuery(project)}`), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: "build" }),
    }),
  )
  result.sessionStatus = session.status
  result.buildsFromSessionAdmission = AgentCatalog.diagnostics().builds - buildsAfterAgentRead

  const put = await read(
    await writeAgent({
      description: "Agent catalog probe",
      mode: "primary",
      hidden: false,
      prompt: "Probe system prompt.",
      model: "test-provider/probe-model",
    }),
  )
  result.putStatus = put.status

  const afterCreate = await agentList()
  const created = afterCreate.find((agent) => agent.name === "agent-catalog-probe")
  result.created = created
    ? {
        description: created.description,
        mode: created.mode,
        hidden: created.hidden,
        model: created.model,
        prompt: created.prompt,
      }
    : undefined
  const createdSummary = (await summaryList()).find((agent) => agent.name === "agent-catalog-probe")
  result.createdSummary = createdSummary
    ? {
        description: createdSummary.description,
        mode: createdSummary.mode,
        hidden: createdSummary.hidden,
        model: createdSummary.model,
        hasPrompt: "prompt" in createdSummary,
      }
    : undefined

  const update = await read(
    await writeAgent({
      description: "Agent catalog probe v2",
      mode: "primary",
      hidden: true,
      prompt: "Probe system prompt v2.",
      model: "test-provider/probe-model-v2",
    }),
  )
  result.updateStatus = update.status
  const afterUpdate = (await agentList()).find((agent) => agent.name === "agent-catalog-probe")
  result.updated = afterUpdate
    ? {
        description: afterUpdate.description,
        hidden: afterUpdate.hidden,
        model: afterUpdate.model,
      }
    : undefined

  // Concurrent reads while the config write bumps the catalog revision: every
  // read must complete (old or new generation) and the final read must reflect
  // the write.
  const raceReads = Array.from({ length: 12 }, () => fetch(url(`/agent${directoryQuery(project)}`)))
  const raceWrite = writeAgent({
    description: "Agent catalog probe race",
    mode: "primary",
    hidden: false,
    prompt: "Probe race prompt.",
    model: "test-provider/probe-model-race",
  })
  const [raceResponses] = await Promise.all([Promise.all(raceReads), raceWrite])
  result.raceStatuses = raceResponses.map((response) => response.status)
  const raceFinal = (await agentList()).find((agent) => agent.name === "agent-catalog-probe")
  result.raceFinal = raceFinal
    ? {
        description: raceFinal.description,
        model: raceFinal.model,
      }
    : undefined

  const deleted = await writeAgent(undefined, "DELETE")
  result.deleteStatus = deleted.status
  result.afterDelete = (await agentList()).some((agent) => agent.name === "agent-catalog-probe")
  result.afterDeleteSummary = (await summaryList()).some((agent) => agent.name === "agent-catalog-probe")
  result.catalogBuilds = AgentCatalog.diagnostics().builds
} finally {
  await server.stop(true)
}

// The served graph can retain process-local handles (watchers, database
// fibers) after a hard stop; the parent only needs the finished result, so
// report it and terminate explicitly instead of waiting on handle teardown.
process.stdout.write(JSON.stringify(result) + "\n")
process.exit(0)
