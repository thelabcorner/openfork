import type { OxpInvocationInfo } from "@opencode-ai/sdk/v2/client"
import { createEffect, createMemo, createSignal, Show } from "solid-js"
import { BasicTool } from "@opencode-ai/session-ui/basic-tool"
import { DiffChanges } from "@opencode-ai/ui/diff-changes"
import { useLanguage } from "@/context/language"
import { detailHints } from "./oxp-detail-model"
import { OxpInvocationDetail, type DetailState } from "./oxp-invocation-detail"
import {
  batchFacts,
  batchComposition,
  batchHasIssue,
  elapsedMs,
  formatDuration,
  invocationFacts,
  isFailure,
  isRunning,
  toolIdentity,
  toolStatus,
} from "./oxp-presentation"
import { say } from "./oxp-phrase"

/**
 * One call in the transcript.
 *
 * Deliberately the same `BasicTool` the live session timeline draws, with the
 * same collapsed anatomy — badge, title, target, outcome facts, right-aligned
 * duration — so a reader moving between a session and this page is not learning
 * a second visual language.
 */
export function OxpInvocationRow(props: {
  item: OxpInvocationInfo
  concurrent: boolean
  /** Ticking clock. Only read by rows that are still running. */
  now: () => number
  detail?: DetailState
  linkBusy?: string
  onEnsureDetail: (invocationID: string) => void
  onOpenSession: (sessionID: string) => void
  onOpenScheduled: () => void
}) {
  const language = useLanguage()
  const [expanded, setExpanded] = createSignal(false)

  // A call expanded during execution may acquire its final outcome later.
  // The shared store invalidates only that detail on settlement; refetch it
  // while open without collapsing or rebuilding the row.
  createEffect(() => {
    if (!expanded()) return
    const current = props.detail
    if (current?.loaded || current?.loading || current?.error) return
    props.onEnsureDetail(props.item.id)
  })

  const running = () => isRunning(props.item)
  const failed = () => isFailure(props.item)

  // A `process` row cannot show its command, and a `find` row cannot show its
  // query, until the detail payload exists — and fetching one per visible row
  // would defeat the whole lazy-detail design. So the row renders what the
  // compact projection has, and upgrades itself for free once the payload is in
  // the cache (after the first expand, or after a revisit).
  const hints = createMemo(() => detailHints(props.item, props.detail?.data))

  const identity = createMemo(() => toolIdentity(props.item, hints()))
  const facts = createMemo(() => invocationFacts(props.item, hints()))
  const batchIssue = () => batchHasIssue(props.item, hints()?.batch)
  const batchFailed = () => props.item.tool === "openfork_batch" && ["failed", "cancelled"].includes(batchFacts(props.item, hints()?.batch).status ?? "")
  const composition = createMemo(() => batchComposition(props.item, hints()))
  const isBatch = () => props.item.tool === "openfork_batch"
  const batchSubtitle = createMemo(() => {
    const counts = composition()
    if (counts) return [
      ...(counts.read ? [language.plural("oxpActivity.batch.read", counts.read)] : []),
      ...(counts.search ? [language.plural("oxpActivity.batch.search", counts.search)] : []),
    ].join(", ")
    const requested = batchFacts(props.item, hints()?.batch).requested
    return requested === undefined ? identity().subtitle : language.t("oxpActivity.batch.requested", { count: requested })
  })
  const batchOutcome = createMemo(() => {
    // The requested count is already in the subtitle. Only actual outcomes
    // and errors belong in the trailing facts slot.
    return facts().facts.filter((fact) =>
      fact.kind !== "t" || fact.key !== "oxpActivity.batch.requested",
    ).map((fact) => say(language, fact)).join(" · ")
  })
  const changeOpen = (open: boolean) => {
    setExpanded(open)
    if (open) props.onEnsureDetail(props.item.id)
  }

  const duration = createMemo(() =>
    formatDuration(elapsedMs(props.item, props.item.completedAt === undefined ? props.now() : 0)),
  )

  return (
    <div data-slot="oxp-row" data-concurrent={props.concurrent ? "true" : undefined} data-oxp-batch-row={isBatch() ? "" : undefined}>
      <BasicTool
        icon={identity().icon}
        status={batchFailed() ? "error" : toolStatus(props.item)}
        allowOpenWhilePending
        defer
        animated
        contentVariant={isBatch() ? "plain" : "card"}
        open={expanded()}
        trigger={{
          title: say(language, identity().title),
          subtitle: isBatch() ? batchSubtitle() : identity().subtitle,
          subtitleMono: identity().subtitleMono,
          subtitleTruncate: identity().subtitleTruncate,
          args: isBatch() ? [] : facts().facts.map((fact) => say(language, fact)),
          result: duration(),
          resultTone: failed() || batchFailed() ? "danger" : running() || batchIssue() ? "warning" : "neutral",
          action: (
            <Show when={isBatch()} fallback={
              <Show when={facts().changes}>{(changes) => <DiffChanges changes={changes()} />}</Show>
            }>
              <Show when={batchOutcome()}>
                <span data-slot="oxp-batch-parent-facts" title={batchOutcome()} data-tone={failed() || batchFailed() ? "danger" : batchIssue() ? "warning" : "neutral"}>
                  {batchOutcome()}
                </span>
              </Show>
            </Show>
          ),
        }}
        onOpenChange={changeOpen}
      >
        <OxpInvocationDetail
          item={props.item}
          state={props.detail}
          duration={duration()}
          linkBusy={props.linkBusy}
          onOpenSession={props.onOpenSession}
          onOpenScheduled={props.onOpenScheduled}
        />
      </BasicTool>
    </div>
  )
}
