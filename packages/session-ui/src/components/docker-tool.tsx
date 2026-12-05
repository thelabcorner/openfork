import { createMemo, createSignal, For, Show, Switch, Match, type JSX } from "solid-js"
import { useI18n, type UiI18n } from "@opencode-ai/ui/context/i18n"
import type { ResultTone } from "./basic-tool"
import { SmartToolOutput } from "./tool-output"
import {
  ToolBadge,
  ToolBlock,
  ToolBoundedList,
  ToolEmpty,
  ToolFields,
  ToolNotice,
  ToolRow,
  ToolStats,
  type Tone,
} from "./tool-parts"
import {
  dockerAction,
  dockerContainerRows,
  dockerCounts,
  dockerFindings,
  dockerGaps,
  dockerIdentity,
  dockerInspectMounts,
  dockerInspectPorts,
  dockerNetworks,
  dockerPlan,
  dockerProjectRows,
  dockerScalar,
  dockerState,
  type DockerAction,
  type DockerContainerRow,
  type DockerFinding,
  type DockerGap,
  type DockerMountInfo,
  type DockerPortInfo,
  type DockerProjectRow,
  type DockerState,
} from "./docker-tool-model"

const ACTION_KEYS = {
  status: "ui.tool.docker.action.status",
  discover: "ui.tool.docker.action.discover",
  overview: "ui.tool.docker.action.overview",
  containers: "ui.tool.docker.action.containers",
  inspect: "ui.tool.docker.action.inspect",
  logs: "ui.tool.docker.action.logs",
  topology: "ui.tool.docker.action.topology",
  diagnose: "ui.tool.docker.action.diagnose",
  plan: "ui.tool.docker.action.plan",
} as const

const STATE_KEYS = {
  complete: "ui.tool.docker.state.complete",
  partial: "ui.tool.docker.state.partial",
  unavailable: "ui.tool.docker.state.unavailable",
} as const

const STATE_TONE: Record<DockerState, Tone> = {
  complete: "success",
  partial: "warning",
  unavailable: "danger",
}

export function dockerActionLabel(i18n: UiI18n, action: string | undefined) {
  if (!action) return undefined
  const key = ACTION_KEYS[action as DockerAction]
  return key ? i18n.t(key) : action
}

const OPERATION_KEYS = {
  start: "ui.tool.docker.operation.start",
  stop: "ui.tool.docker.operation.stop",
  restart: "ui.tool.docker.operation.restart",
} as const

function planOperationLabel(i18n: UiI18n, operation: string | undefined) {
  if (!operation) return undefined
  const key = OPERATION_KEYS[operation as keyof typeof OPERATION_KEYS]
  return key ? i18n.t(key) : operation
}

function planDispositionLabel(i18n: UiI18n, disposition: "change" | "noop") {
  return i18n.t(disposition === "noop" ? "ui.tool.docker.plan.noop" : "ui.tool.docker.plan.change")
}

function stateLabel(i18n: UiI18n, state: DockerState) {
  return i18n.t(STATE_KEYS[state])
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function containerTone(row: DockerContainerRow): Tone {
  if (row.health === "unhealthy") return "danger"
  if (row.running === false) return "warning"
  if (row.health === "starting") return "warning"
  if (row.running === true) return "success"
  return "neutral"
}

function healthTone(health: string): Tone {
  if (health === "healthy") return "success"
  if (health === "unhealthy") return "danger"
  if (health === "starting") return "warning"
  return "neutral"
}

function severityTone(severity: DockerFinding["severity"]): Tone {
  if (severity === "critical") return "danger"
  if (severity === "warning") return "warning"
  return "info"
}

function gapMessage(i18n: UiI18n, gap: DockerGap): string {
  switch (gap.kind) {
    case "rowsTruncated":
      return i18n.t("ui.tool.docker.gap.rowsTruncated", { shown: gap.shown, observed: gap.observed })
    case "excluded":
      return i18n.t("ui.tool.docker.gap.excluded", { count: gap.count })
    case "invalid":
      return i18n.t("ui.tool.docker.gap.invalid", { count: gap.count })
    case "truncated":
      return i18n.t("ui.tool.docker.gap.truncated")
    case "projectsUnavailable":
      return i18n.t("ui.tool.docker.gap.projectsUnavailable", { reason: gap.reason })
    case "outputTruncated":
      return i18n.t("ui.tool.docker.gap.outputTruncated")
    case "noObservations":
      return i18n.t("ui.tool.docker.gap.noObservations")
    case "logsPartial":
      return i18n.t("ui.tool.docker.gap.logsPartial")
    case "portsTruncated":
      return i18n.t("ui.tool.docker.gap.portsTruncated")
    case "dependenciesTruncated":
      return i18n.t("ui.tool.docker.gap.dependenciesTruncated")
  }
}

function ProjectList(props: { rows: readonly DockerProjectRow[] }) {
  const i18n = useI18n()
  return (
    <Show
      when={props.rows.length > 0}
      fallback={<ToolEmpty>{i18n.t("ui.tool.docker.empty.projects")}</ToolEmpty>}
    >
      <ToolBlock label={i18n.t("ui.tool.docker.rows.projects")} trailing={String(props.rows.length)}>
        <ToolBoundedList items={props.rows} limit={8} scroll>
          {(row) => (
            <ToolRow
              primary={row.name}
              trailing={
                <Show when={row.status || row.configFiles !== undefined}>
                  <span data-slot="docker-project-meta">
                    <Show when={row.status}>
                      <ToolBadge>{row.status!}</ToolBadge>
                    </Show>
                    <Show when={row.configFiles !== undefined}>
                      <span>{i18n.plural("ui.tool.docker.project.files", row.configFiles!)}</span>
                    </Show>
                  </span>
                </Show>
              }
            />
          )}
        </ToolBoundedList>
      </ToolBlock>
    </Show>
  )
}

function ContainerList(props: { rows: readonly DockerContainerRow[]; topology?: boolean }) {
  const i18n = useI18n()
  const meta = (row: DockerContainerRow) => {
    const items: JSX.Element[] = []
    if (row.health) {
      items.push(<ToolBadge tone={healthTone(row.health)}>{row.health}</ToolBadge>)
    }
    if (row.running === false && row.exitCode !== undefined) {
      items.push(<span>{i18n.t("ui.tool.docker.container.exit", { code: row.exitCode })}</span>)
    }
    if (row.restartCount !== undefined && row.restartCount > 0) {
      items.push(<span>{i18n.t("ui.tool.docker.container.restarts", { count: row.restartCount })}</span>)
    }
    const portCount = row.portCount ?? row.ports.length
    if (portCount > 0) {
      items.push(<span>{i18n.t("ui.tool.docker.container.ports", { count: portCount })}</span>)
    }
    return items
  }
  const secondary = (row: DockerContainerRow) => {
    const parts = [row.service, row.id ? row.id.slice(0, 12) : undefined]
    if (props.topology && row.dependencies.length > 0) {
      parts.push(
        i18n.t("ui.tool.docker.container.dependencies", { names: row.dependencies.join(", ") }),
      )
    }
    return parts.filter(Boolean).join(" · ") || undefined
  }
  return (
    <Show
      when={props.rows.length > 0}
      fallback={<ToolEmpty>{i18n.t("ui.tool.docker.empty.containers")}</ToolEmpty>}
    >
      <ToolBlock label={i18n.t("ui.tool.docker.rows.containers")} trailing={String(props.rows.length)}>
        <ToolBoundedList items={props.rows} limit={8} scroll>
          {(row) => (
            <ToolRow
              lead={
                <ToolBadge tone={containerTone(row)}>
                  {row.state ?? (row.running === true ? "running" : "unknown")}
                </ToolBadge>
              }
              primary={row.name}
              secondary={secondary(row)}
              trailing={
                <Show when={meta(row).length > 0}>
                  <span data-slot="docker-container-meta">
                    <For each={meta(row)}>{(item) => <span data-slot="docker-container-meta-item">{item}</span>}</For>
                  </span>
                </Show>
              }
            />
          )}
        </ToolBoundedList>
      </ToolBlock>
    </Show>
  )
}

function FindingList(props: { rows: readonly DockerFinding[] }) {
  const i18n = useI18n()
  return (
    <Show when={props.rows.length > 0}>
      <ToolBlock label={i18n.t("ui.tool.docker.rows.findings")} trailing={String(props.rows.length)}>
        <ToolBoundedList items={props.rows} limit={8} scroll>
          {(row) => (
            <ToolRow
              lead={<ToolBadge tone={severityTone(row.severity)}>{row.severity}</ToolBadge>}
              primary={row.code ?? i18n.t("ui.tool.docker.finding")}
              secondary={row.detail}
              mono={!!row.code}
            />
          )}
        </ToolBoundedList>
      </ToolBlock>
    </Show>
  )
}

function InspectDetails(props: {
  ports: readonly DockerPortInfo[]
  mounts: readonly DockerMountInfo[]
}) {
  const i18n = useI18n()
  return (
    <>
      <Show when={props.ports.length > 0}>
        <ToolBlock label={i18n.t("ui.tool.docker.field.ports")} trailing={String(props.ports.length)}>
          <ToolBoundedList items={props.ports} limit={8} scroll>
            {(port) => (
              <ToolRow
                primary={port.container}
                secondary={port.host}
                trailing={port.published}
              />
            )}
          </ToolBoundedList>
        </ToolBlock>
      </Show>
      <Show when={props.mounts.length > 0}>
        <ToolBlock label={i18n.t("ui.tool.docker.field.mounts")} trailing={String(props.mounts.length)}>
          <ToolBoundedList items={props.mounts} limit={8} scroll>
            {(mount) => (
              <ToolRow
                primary={mount.destination}
                secondary={mount.type}
                trailing={
                  <Show when={mount.readOnly}>
                    <ToolBadge tone="warning">{i18n.t("ui.tool.docker.mount.readOnly")}</ToolBadge>
                  </Show>
                }
              />
            )}
          </ToolBoundedList>
        </ToolBlock>
      </Show>
    </>
  )
}

export function DockerOutput(props: {
  output?: string
  metadata?: Record<string, unknown>
  status?: string
}) {
  const i18n = useI18n()
  const [showRaw, setShowRaw] = createSignal(false)
  const metadata = () => props.metadata ?? {}
  const state = createMemo(() => dockerState({ metadata: metadata(), status: props.status }))
  const action = createMemo(() => dockerAction(metadata()))
  const identity = createMemo(() => dockerIdentity(metadata()))
  const counts = createMemo(() => dockerCounts(metadata()))
  const gaps = createMemo(() => dockerGaps(metadata()))
  const projects = createMemo(() => dockerProjectRows(metadata()))
  const containers = createMemo(() => dockerContainerRows(metadata()))
  const findings = createMemo(() => dockerFindings(metadata()))
  const ports = createMemo(() => dockerInspectPorts(metadata()))
  const mounts = createMemo(() => dockerInspectMounts(metadata()))
  const networks = createMemo(() => dockerNetworks(metadata()))
  const plan = createMemo(() => dockerPlan(metadata()))

  const fields = createMemo(() => {
    const items: { key: string; value: JSX.Element; mono?: boolean }[] = []
    const id = identity()
    const value = metadata()
    const push = (key: string, text: string | undefined, mono = true) => {
      if (text) items.push({ key, value: text, mono })
    }
    push(i18n.t("ui.tool.docker.field.project"), id.project)
    push(i18n.t("ui.tool.docker.field.service"), id.service)
    push(i18n.t("ui.tool.docker.field.container"), id.container)
    push(i18n.t("ui.tool.docker.field.id"), id.id)
    push(i18n.t("ui.tool.docker.field.context"), id.context)
    push(i18n.t("ui.tool.docker.field.transport"), id.transport)

    if (action() === "status" || action() === "discover") {
      const reachable = value.daemonReachable
      if (typeof reachable === "boolean") {
        items.push({
          key: i18n.t("ui.tool.docker.field.daemon"),
          value: (
            <ToolBadge tone={reachable ? "success" : "danger"}>
              {i18n.t(reachable ? "ui.tool.docker.daemon.reachable" : "ui.tool.docker.daemon.unreachable")}
            </ToolBadge>
          ),
        })
      }
      push(i18n.t("ui.tool.docker.field.client"), stringValue(value.client))
      push(i18n.t("ui.tool.docker.field.server"), stringValue(value.server))
      push(i18n.t("ui.tool.docker.field.compose"), stringValue(value.compose))
    }

    if (action() === "inspect") {
      const row = containers()[0]
      if (row) {
        push(i18n.t("ui.tool.docker.field.state"), row.state, false)
        if (row.running !== undefined) {
          items.push({
            key: i18n.t("ui.tool.docker.field.running"),
            value: (
              <ToolBadge tone={row.running ? "success" : "warning"}>
                {i18n.t(row.running ? "ui.tool.docker.value.yes" : "ui.tool.docker.value.no")}
              </ToolBadge>
            ),
          })
        }
        push(i18n.t("ui.tool.docker.field.health"), row.health, false)
        if (row.exitCode !== undefined) push(i18n.t("ui.tool.docker.field.exit"), String(row.exitCode))
        if (row.restartCount !== undefined) push(i18n.t("ui.tool.docker.field.restarts"), String(row.restartCount))
        if (row.dependencies.length > 0) {
          push(i18n.t("ui.tool.docker.field.dependencies"), row.dependencies.join(", "))
        }
      }
      if (networks().length > 0) {
        push(i18n.t("ui.tool.docker.field.networks"), networks().join(", "))
      }
    }

    if (action() === "plan") {
      const preview = plan()
      if (preview) {
        items.push({
          key: i18n.t("ui.tool.docker.plan.operation"),
          value: planOperationLabel(i18n, preview.operation) ?? preview.operation,
        })
        items.push({
          key: i18n.t("ui.tool.docker.plan.disposition"),
          value: (
            <ToolBadge tone={preview.disposition === "change" ? "warning" : "neutral"}>
              {planDispositionLabel(i18n, preview.disposition)}
            </ToolBadge>
          ),
        })
        push(i18n.t("ui.tool.docker.field.state"), preview.observed.state, false)
        items.push({
          key: i18n.t("ui.tool.docker.field.running"),
          value: (
            <ToolBadge tone={preview.observed.running ? "success" : "warning"}>
              {i18n.t(preview.observed.running ? "ui.tool.docker.value.yes" : "ui.tool.docker.value.no")}
            </ToolBadge>
          ),
        })
        if (preview.observed.exitCode !== undefined) {
          push(i18n.t("ui.tool.docker.field.exit"), String(preview.observed.exitCode))
        }
        if (preview.observed.restartCount !== undefined) {
          push(i18n.t("ui.tool.docker.field.restarts"), String(preview.observed.restartCount))
        }
        items.push({
          key: i18n.t("ui.tool.docker.plan.desiredRunning"),
          value: (
            <ToolBadge tone={preview.desiredRunning ? "success" : "warning"}>
              {i18n.t(preview.desiredRunning ? "ui.tool.docker.value.yes" : "ui.tool.docker.value.no")}
            </ToolBadge>
          ),
        })
        push(i18n.t("ui.tool.docker.plan.fingerprint"), preview.fingerprint)
      }
    }

    if (action() === "logs") {
      const tail = numberValue(value.tail)
      if (tail !== undefined) push(i18n.t("ui.tool.docker.field.tail"), String(tail))
      push(i18n.t("ui.tool.docker.field.since"), stringValue(value.since))
      if (typeof value.truncated === "boolean") {
        items.push({
          key: i18n.t("ui.tool.docker.field.truncated"),
          value: (
            <ToolBadge tone={value.truncated ? "warning" : "neutral"}>
              {i18n.t(value.truncated ? "ui.tool.docker.value.yes" : "ui.tool.docker.value.no")}
            </ToolBadge>
          ),
        })
      }
      if (value.redacted === true) {
        items.push({
          key: i18n.t("ui.tool.docker.field.redacted"),
          value: <ToolBadge tone="info">{i18n.t("ui.tool.docker.value.yes")}</ToolBadge>,
        })
      }
    }
    return items
  })

  const stats = createMemo(() => {
    const items: { label: string; value: string; tone?: Tone }[] = []
    const count = counts()
    if (count.projects !== undefined) {
      items.push({ label: i18n.t("ui.tool.docker.stat.projects"), value: String(count.projects) })
    }
    if (count.services !== undefined) {
      items.push({ label: i18n.t("ui.tool.docker.stat.services"), value: String(count.services) })
    }
    if (count.containers !== undefined) {
      items.push({ label: i18n.t("ui.tool.docker.stat.containers"), value: String(count.containers) })
    }
    if (count.findings !== undefined) {
      const critical = findings().some((finding) => finding.severity === "critical")
      items.push({
        label: i18n.t("ui.tool.docker.stat.findings"),
        value: String(count.findings),
        tone: critical ? "danger" : "warning",
      })
    }
    if (count.excluded !== undefined) {
      items.push({ label: i18n.t("ui.tool.docker.stat.excluded"), value: String(count.excluded), tone: "warning" })
    }
    if (count.invalid !== undefined) {
      items.push({ label: i18n.t("ui.tool.docker.stat.invalid"), value: String(count.invalid), tone: "warning" })
    }
    if (count.duplicates !== undefined) {
      items.push({ label: i18n.t("ui.tool.docker.stat.duplicates"), value: String(count.duplicates), tone: "warning" })
    }
    return items
  })

  const rawToggle = () => (
    <Show when={props.output}>
      <button
        type="button"
        data-component="tool-more"
        aria-expanded={showRaw()}
        onClick={() => setShowRaw((value) => !value)}
      >
        {i18n.t(showRaw() ? "ui.tool.docker.raw.hide" : "ui.tool.docker.raw.show")}
      </button>
      <Show when={showRaw()}>
        <div data-slot="docker-tool-raw-output">
          <SmartToolOutput output={props.output!} />
        </div>
      </Show>
    </Show>
  )

  return (
    <div data-component="docker-tool-output" data-action={action()} data-state={plan() ? "preview" : state()}>
      <Show
        when={plan()}
        fallback={
          <Show when={state()}>
            {(value) => (
              <div data-component="tool-strip">
                <ToolBadge tone={STATE_TONE[value()]}>{stateLabel(i18n, value())}</ToolBadge>
                <Show when={action()}>
                  {(actionValue) => <ToolBadge mono>{dockerActionLabel(i18n, actionValue())}</ToolBadge>}
                </Show>
              </div>
            )}
          </Show>
        }
      >
        <div data-component="tool-strip">
          <ToolBadge tone="info">{i18n.t("ui.tool.docker.plan.preview")}</ToolBadge>
          <ToolBadge tone="warning">{i18n.t("ui.tool.docker.plan.noApproval")}</ToolBadge>
          <ToolBadge tone="warning">{i18n.t("ui.tool.docker.plan.noExecution")}</ToolBadge>
        </div>
      </Show>
      <ToolFields items={fields()} />
      <Show when={plan()}>
        <ToolNotice message={i18n.t("ui.tool.docker.plan.note")} />
      </Show>
      <ToolStats items={stats()} />
      <For each={gaps()}>
        {(gap) => <ToolNotice tone={state() === "unavailable" ? "danger" : "warning"} message={gapMessage(i18n, gap)} />}
      </For>
      <Switch>
        <Match when={action() === "discover"}>
          <ProjectList rows={projects()} />
        </Match>
        <Match when={action() === "diagnose"}>
          <FindingList rows={findings()} />
          <ContainerList rows={containers()} />
        </Match>
        <Match when={action() === "inspect"}>
          <InspectDetails ports={ports()} mounts={mounts()} />
        </Match>
        <Match when={action() === "overview" || action() === "containers" || action() === "topology"}>
          <ContainerList rows={containers()} topology={action() === "topology"} />
        </Match>
      </Switch>
      {rawToggle()}
    </div>
  )
}

export function dockerTriggerSummary(
  i18n: UiI18n,
  input: { metadata?: unknown; status?: string },
): { text: string; tone: ResultTone } | undefined {
  const state = dockerState(input)
  if (!state) return undefined
  const action = dockerAction(input.metadata)
  const tone: ResultTone = state === "complete" ? "success" : state === "partial" ? "warning" : "danger"
  const fallback = () => ({ text: stateLabel(i18n, state), tone })
  const preview = dockerPlan(input.metadata)
  if (preview) {
    const operation = planOperationLabel(i18n, preview.operation) ?? preview.operation
    return {
      text: `${i18n.t("ui.tool.docker.plan.preview")} · ${planDispositionLabel(i18n, preview.disposition)} · ${operation}`,
      tone: "neutral",
    }
  }

  if (action === "status") {
    const reachable = dockerScalar(input.metadata, "daemonReachable")
    if (reachable === false) return { text: i18n.t("ui.tool.docker.daemon.unreachable"), tone: "danger" }
    if (reachable === true) {
      const label = i18n.t("ui.tool.docker.daemon.reachable")
      return { text: state === "complete" ? label : `${label} · ${stateLabel(i18n, state)}`, tone }
    }
    return fallback()
  }
  if (action === "logs") return { text: i18n.t("ui.tool.docker.state.partial"), tone: "warning" }
  if (action === "inspect") {
    const row = dockerContainerRows(input.metadata)[0]
    if (row?.state) {
      const inspectTone: ResultTone =
        row.health === "unhealthy"
          ? "danger"
          : row.running === false
            ? "warning"
            : row.running === true
              ? "success"
              : "neutral"
      return { text: row.state, tone: inspectTone }
    }
  }
  if (action === "diagnose") {
    const findings = dockerFindings(input.metadata)
    const critical = findings.some((finding) => finding.severity === "critical")
    return {
      text:
        findings.length === 0
          ? i18n.t("ui.tool.docker.result.clean")
          : i18n.plural("ui.tool.docker.result.findings", findings.length),
      tone: critical ? "danger" : findings.length > 0 ? "warning" : "success",
    }
  }
  const counts = dockerCounts(input.metadata)
  if (action === "discover") {
    if (counts.projects !== undefined) {
      return { text: i18n.plural("ui.tool.docker.result.projects", counts.projects), tone }
    }
    return fallback()
  }
  if (counts.containers !== undefined) {
    return { text: i18n.plural("ui.tool.docker.result.containers", counts.containers), tone }
  }
  return fallback()
}
