import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { Icon } from "@opencode-ai/ui/v2/icon"
import { IconButtonV2 } from "@opencode-ai/ui/v2/icon-button-v2"
import { TooltipV2 } from "@opencode-ai/ui/v2/tooltip-v2"
import { Popover } from "@opencode-ai/ui/popover"
import { Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { useLanguage } from "@/context/language"
import { useSupervision } from "@/context/supervision"
import { usePlatform } from "@/context/platform"
import { useServerSDK } from "@/context/server-sdk"
import { ServerConnection } from "@/context/server"
import { useSync } from "@/context/sync"
import { useSettings } from "@/context/settings"
import type { PromptInputState } from "./prompt-input/contracts"
import { plainReviewDraft, reviewCriteria, queueReviewedDraft, supportedReviewWorkerModel, type CompletionControlIntent } from "./supervision-completion-control"
import { showToast } from "@/utils/toast"
import { pollSupervisionWhileWorking, supervisionBlockedKey } from "./supervision-status-presentation"
import { supervisionControlFailure, type SupervisionControlAction } from "./supervision-control-failure"
import { SettingsModelPickerV2 } from "./settings-v2/parts/model-picker"

const PHASE_LABEL: Record<string, string> = {
  disabled: "supervision.shelf.disabled",
  starting: "supervision.shelf.starting",
  observing: "supervision.shelf.observing",
  reviewing: "supervision.shelf.reviewing",
  degraded: "supervision.shelf.degraded",
  intervention_pending: "supervision.shelf.interventionPending",
  held: "supervision.shelf.held",
  paused: "supervision.shelf.paused",
  recovery: "supervision.shelf.recovery",
  unknown: "supervision.shelf.unknown",
}

/**
 * Composer toolbar control beside Goal Mode, with opt-in controls in a small
 * on-demand popover. Never reserves space above the user's editor. The host
 * owns supervision authority and all durable pair lifecycle; UI shows only
 * honest status, configuration, and explicit user-initiated actions.
 */
export function SupervisionComposerControl(props: { sessionID: string; prompt: PromptInputState }) {
  const supervision = useSupervision()
  const language = useLanguage()
  const platform = usePlatform()
  const server = useServerSDK()
  const sync = useSync()
  const settings = useSettings()
  const current = () => supervision.status(props.sessionID)
  const [available, setAvailable] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [expanded, setExpanded] = createSignal(false)
  const [shown, setShown] = createSignal(false)
  const [reviewOpen, setReviewOpen] = createSignal(false)
  const [criteria, setCriteria] = createSignal("")
  const [correction, setCorrection] = createSignal(false)
  const [shareAcrossRoutes, setShareAcrossRoutes] = createSignal(false)
  const [controlIssue, setControlIssue] = createSignal<string>()
  const session = () => sync().session.get(props.sessionID)
  const working = () => sync().data.session_working(props.sessionID)
  const completion = () => current()?.completion
  const queued = () => completion()?.state === "not_reviewed" && completion()?.reason === "human_root_not_promoted"
  const draft = () => props.prompt.ready() ? plainReviewDraft(props.prompt.current(), props.prompt.context.items().length) : undefined
  const local = () => available() && !!platform.completionControl && ServerConnection.builtin(server().server)
  const idle = () => !working() && !session()?.pausedAt && !busy()
  const supportedWorker = () => {
    const value = session()
    return !!value && !value.parentID && !value.humanInterjection &&
      (value.agent === "build" || value.agent === "plan") && supportedReviewWorkerModel(value.model) &&
      !value.revert && !value.time.compacting && !value.time.archived
  }
  const target = () => {
    const pair = current()?.pair
    return pair?.enabled && pair.workerSessionID === props.sessionID
      ? { workerSessionID: props.sessionID, supervisionID: pair.supervisionID, epoch: pair.epoch, expectedRevision: pair.revision }
      : undefined
  }
  createEffect(() => {
    const owner = server()
    props.sessionID
    setAvailable(false)
    setExpanded(false)
    setShown(false)
    setReviewOpen(false)
    setCriteria("")
    setCorrection(false)
    setShareAcrossRoutes(false)
    setControlIssue(undefined)
    if (!platform.completionControl || !ServerConnection.builtin(owner.server)) return
    let live = true
    onCleanup(() => { live = false })
    void platform.completionControl.available(owner.url).then(value => {
      if (live && server() === owner) setAvailable(value)
    }).catch(() => undefined)
  })
  const shouldPoll = createMemo(() =>
    pollSupervisionWhileWorking({ enabled: current()?.enabled, working: working() }))
  // A primitive boolean memo prevents each refreshed status projection from
  // restarting its own timer or sending another immediate request. Check
  // while the foreground worker is active; idle/disabled Sessions do not poll.
  createEffect(() => {
    const id = props.sessionID
    const owner = server()
    if (!shouldPoll()) return
    void supervision.refresh(id)
    const timer = setInterval(() => {
      if (server() === owner && props.sessionID === id) void supervision.refresh(id)
    }, 3_000)
    onCleanup(() => clearInterval(timer))
  })
  const notifyFailure = () => showToast({
    title: language.t("supervision.completion.unconfirmed"),
    description: language.t("supervision.completion.checkBeforeRetry"),
  })

  const controlFailure = (action: SupervisionControlAction, error: unknown) => {
    const detail = supervisionControlFailure(error)
    const description = language.t(detail.key) + (detail.status ? ` (HTTP ${detail.status})` : "")
    setControlIssue(description)
    setShown(true)
    showToast({
      variant: "error",
      title: language.t("supervision.control.failed." + action),
      description,
    })
  }
  const confirmedControl = (result: { outcome: "applied" | "already"; refreshed: boolean }) => {
    setControlIssue(result.refreshed ? undefined : language.t("supervision.control.confirmedWithoutRefresh"))
  }
  const refreshNow = async () => {
    if (busy()) return
    const id = props.sessionID
    const owner = server()
    setBusy(true)
    try {
      await supervision.inspect(id)
      if (server() === owner && props.sessionID === id) setControlIssue(undefined)
    } catch (error) {
      if (server() === owner && props.sessionID === id) controlFailure("refresh", error)
    } finally {
      setBusy(false)
    }
  }
  const toggle = async () => {
    if (busy()) return
    const id = props.sessionID
    const owner = server()
    const value = current()
    if (!value?.enabled) {
      const model = settings.general.continuousSupervision()?.model
      if (!model?.providerID || !model.modelID) {
        setShown(true)
        setControlIssue(language.t("supervision.completion.chooseReviewer"))
        showToast({ title: language.t("supervision.completion.chooseReviewer") })
        return
      }
      setBusy(true)
      try {
        const sharing = shareAcrossRoutes()
        const result = await supervision.mutate(id, "enable", {
          policy: model, allowCrossRoute: sharing, consent: { dataSharing: sharing },
        })
        if (server() === owner && props.sessionID === id) {
          confirmedControl(result)
          setShareAcrossRoutes(false)
        }
      } catch (error) {
        if (server() === owner && props.sessionID === id) controlFailure("enable", error)
      } finally { setBusy(false) }
      return
    }
    setBusy(true)
    try {
      const result = await supervision.mutate(id, "disable")
      if (server() === owner && props.sessionID === id) {
        confirmedControl(result)
        // Every new enable needs its own affirmative sharing choice.
        setShareAcrossRoutes(false)
      }
    }
    catch (error) {
      if (server() === owner && props.sessionID === id) controlFailure("disable", error)
    }
    finally { setBusy(false) }
  }
  const repair = async () => {
    if (busy() || !current()?.enabled || current()?.pair?.auditorSessionID) return
    const id = props.sessionID
    const owner = server()
    setBusy(true)
    try {
      const result = await supervision.mutate(id, "repair")
      if (server() === owner && props.sessionID === id) confirmedControl(result)
    } catch (error) {
      if (server() === owner && props.sessionID === id) controlFailure("repair", error)
    } finally { setBusy(false) }
  }
  const queue = async () => {
    const control = platform.completionControl
    const fence = target()
    const task = draft()
    const acceptanceCriteria = reviewCriteria(criteria())
    if (!local() || !idle() || !supportedWorker() || !control || !fence || queued() || !task || !acceptanceCriteria) return
    const owner = server()
    const captured = props.prompt.capture()
    const original = captured.current()
    setBusy(true)
    try {
      const result = await queueReviewedDraft({
        platform: control, url: owner.url,
        intent: { ...fence, action: "queue", task, acceptanceCriteria, allowOneCorrection: correction() },
        clearIfUnchanged: () => {
          if (server() === owner && props.sessionID === fence.workerSessionID &&
            props.prompt.capture() === captured && captured.current() === original &&
            plainReviewDraft(captured.current(), captured.context.items().length) === task)
            captured.reset()
        },
       })
       if (server() === owner && props.sessionID === fence.workerSessionID && result.state === "applied") {
        setExpanded(false)
        setCriteria("")
        setCorrection(false)
        showToast({ title: language.t("supervision.completion.queued") })
      }
    } catch {
      notifyFailure()
    } finally {
      if (server() === owner) await supervision.refresh(fence.workerSessionID, true)
      setBusy(false)
    }
  }
  const reduce = async (action: "revoke" | "end") => {
    const control = platform.completionControl
    const fence = target()
    const status = completion()
    if (!local() || busy() || !control || !fence || !status?.rootMessageID) return
    const intent: CompletionControlIntent = action === "end"
      ? { ...fence, action, rootMessageID: status.rootMessageID, decisionID: status.decisionID ?? "" }
      : { ...fence, action, rootMessageID: status.rootMessageID }
    if (action === "end" && (!status.decisionID || status.state !== "objected" || status.correction === "promoted")) return
    const owner = server()
    setBusy(true)
    try { await control.confirm(owner.url, intent) }
    catch { notifyFailure() }
    finally {
      if (server() === owner) await supervision.refresh(fence.workerSessionID, true)
      setBusy(false)
    }
  }
  // Explicit user wake, never an automatic continuation after authorization.
  // Do not fall back to Resume: it can clear a durable user pause.
  const runQueued = async () => {
    if (!local() || !idle() || !queued()) return
    const owner = server()
    const id = props.sessionID
    const root = completion()?.rootMessageID
    const fence = target()
    if (!root || !fence) return
    // Same owner-scoped V1 client as the supervision projection. Do not route
    // this experimental operation through a cross-protocol Resume adapter.
    const api = owner.client.session
    setBusy(true)
    try {
      if (!(await supervision.refresh(id, true))) return
      const fresh = target()
      if (server() !== owner || props.sessionID !== id || !queued() || completion()?.rootMessageID !== root ||
        working() || session()?.pausedAt || !fresh || fresh.supervisionID !== fence.supervisionID ||
        fresh.epoch !== fence.epoch || fresh.expectedRevision !== fence.expectedRevision) return
      await api.wakeReviewedTask({
        sessionID: id, rootMessageID: root, supervisionID: fence.supervisionID,
        epoch: fence.epoch, expectedRevision: fence.expectedRevision,
      }, { throwOnError: true })
    } catch { notifyFailure() }
    finally {
      if (server() === owner) await supervision.refresh(id, true)
      setBusy(false)
    }
  }

  return (
    <div data-component="supervision-composer-control" data-supervision-phase={current()?.phase ?? "unknown"}
      class="flex shrink-0 items-center">
      <TooltipV2 placement="top" value={language.t("supervision.shelf.title") + " · " +
        language.t(PHASE_LABEL[current()?.phase ?? "unknown"] ?? "supervision.shelf.unknown")}>
        <IconButtonV2
          type="button"
          size="large"
          variant="ghost-muted"
          aria-label={language.t("supervision.control.launcher")}
          aria-pressed={current()?.enabled === true}
          data-supervision-launcher=""
          data-supervision-active={current()?.enabled === true ? "true" : "false"}
          disabled={busy()}
          class={"shrink-0 !rounded-r-[3px] " +
            (current()?.enabled ? current()?.phase === "degraded"
              ? "!text-v2-state-fg-warning bg-v2-overlay-simple-overlay-hover"
              : "!text-v2-icon-icon-accent bg-v2-overlay-simple-overlay-hover" : "")}
          icon={<Icon name={current()?.enabled ? "shield-check" : "shield"} size="small" />}
          onClick={() => void toggle()}
        />
      </TooltipV2>
      <Popover
        open={shown()}
        onOpenChange={setShown}
        placement="top-start"
        gutter={6}
        flip
        slide
        fitViewport
        shift={2}
        overflowPadding={8}
        onOpenAutoFocus={(event) => event.preventDefault()}
        ownedPortalSelector='[data-component="menu-v2-content"]'
        triggerAs={IconButtonV2}
        triggerProps={{
          type: "button", size: "large", variant: "ghost-muted",
          "aria-label": language.t("supervision.control.settings"),
          "data-supervision-menu": "",
          class: "shrink-0 !w-5 !rounded-l-[3px]",
        }}
        trigger={<Icon name="chevron-down" size="small" class="size-3" />}
        class="[&_[data-slot=popover-body]]:p-0 w-[390px] max-w-[calc(100vw-16px)] overflow-hidden rounded-[8px] border border-v2-border-border-muted bg-v2-background-bg-base shadow-[var(--v2-elevation-floating)]"
        style={{
          "max-height": "min(380px, var(--kb-popper-content-available-height, calc(100dvh - 16px)))",
        }}
      >
        <div data-component="supervision-control-menu" class="flex min-h-0 min-w-0 flex-col overflow-hidden">
          <div class="flex h-9 shrink-0 items-center gap-2 border-b border-v2-border-border-muted bg-v2-background-bg-layer-01 px-2.5">
            <Icon name="shield" size="small" class="size-3.5 shrink-0 text-v2-icon-icon-muted" />
            <span class="min-w-0 flex-1 truncate text-[11px] font-[600] text-v2-text-text-base">
              {language.t("supervision.shelf.title")}
            </span>
            <span class="truncate text-[10px] text-v2-text-text-muted" data-supervision-menu-status="">
              {language.t(PHASE_LABEL[current()?.phase ?? "unknown"] ?? "supervision.shelf.unknown")}
            </span>
            <TooltipV2 placement="top" value={language.t("supervision.completion.refresh")}>
              <IconButtonV2 type="button" variant="ghost-muted" size="small"
                disabled={busy()} aria-label={language.t("supervision.completion.refresh")}
                data-supervision-refresh=""
                icon={<Icon name="reset" size="small" />}
                onClick={() => void refreshNow()}
              />
            </TooltipV2>
          </div>

          <div class="min-h-0 flex-1 overflow-y-auto overflow-x-hidden no-scrollbar text-[11px]">
            <Show when={controlIssue()}>
              <div data-component="supervision-control-error" role="alert"
                class="border-b border-v2-border-border-muted px-2.5 py-2 text-v2-state-fg-warning">
                {controlIssue()}
              </div>
            </Show>
            <Show when={current()} fallback={
              <div class="px-2.5 py-3 text-v2-text-text-muted">
                {language.t("supervision.control.statusNotLoaded")}
              </div>
            }>
              <Show when={current()?.enabled}>
                <div class="border-b border-v2-border-border-muted px-2.5 py-2 text-v2-text-text-muted" data-component="supervision-health">
                  <div>{current()?.pair?.auditorSessionID
                    ? language.t("supervision.shelf.auditorProvisioned")
                    : language.t("supervision.shelf.auditorMissing")}</div>
                  <Show when={current()?.blocked}>
                    <p class="mt-1 text-v2-text-text-base" role="status">
                      {language.t(supervisionBlockedKey(current()?.blocked) ?? "supervision.issue.generic")}
                    </p>
                  </Show>
                  <Show when={!current()?.blocked && current()?.phase === "unknown"}>
                    <p class="mt-1">{language.t("supervision.shelf.notLive")}</p>
                  </Show>
                  <Show when={working() && (current()?.phase === "unknown" || current()?.phase === "starting")}>
                    <p class="mt-1">{language.t("supervision.shelf.nextAttempt")}</p>
                  </Show>
                  <Show when={!current()?.pair?.auditorSessionID}>
                    <ButtonV2 size="small" variant="neutral" disabled={busy()}
                      onClick={() => void repair()}>
                      {language.t("supervision.control.retrySetup")}
                    </ButtonV2>
                  </Show>
                </div>
              </Show>

              <Show when={!current()?.enabled}>
                <div class="flex min-h-9 items-center gap-2 border-b border-v2-border-border-muted px-2.5 py-1">
                  <span class="shrink-0 text-[10px] font-[600] text-v2-text-text-muted">
                    {language.t("settings.general.row.continuousSupervisionModel.title")}
                  </span>
                  <div class="ml-auto min-w-0">
                    <SettingsModelPickerV2 compact action="supervision-composer-reviewer-model"
                      value={settings.general.continuousSupervision()?.model}
                      defaultLabel={language.t("settings.general.row.continuousSupervisionModel.default")}
                      onChange={(model) => {
                        const old = settings.general.continuousSupervision() ?? {}
                        settings.general.setContinuousSupervision({ ...old, model })
                      }}
                    />
                  </div>
                </div>
                <label class="flex min-h-9 cursor-pointer items-center gap-2 border-b border-v2-border-border-muted px-2.5 py-1.5 text-v2-text-text-base">
                  <input type="checkbox" checked={shareAcrossRoutes()} disabled={busy()}
                    aria-label={language.t("supervision.sharing.allow")}
                    onChange={(event) => setShareAcrossRoutes(event.currentTarget.checked)} />
                  <span>{language.t("supervision.sharing.allow")}</span>
                </label>
                <Show when={shareAcrossRoutes()}>
                  <p class="border-b border-v2-border-border-muted px-2.5 py-2 text-[10px] text-v2-text-text-muted">
                    {language.t("supervision.sharing.explain")}
                  </p>
                </Show>
              </Show>

              <Show when={current()?.enabled}>
                <section class="border-b border-v2-border-border-muted">
                  <button type="button" data-supervision-review-toggle=""
                    class="flex h-8 w-full min-w-0 items-center gap-2 px-2.5 text-left text-v2-text-text-base hover:bg-v2-overlay-simple-overlay-hover"
                    aria-expanded={reviewOpen()} onClick={() => setReviewOpen(!reviewOpen())}>
                    <Icon name="review" size="small" class="size-3 text-v2-icon-icon-muted" />
                    <span class="min-w-0 flex-1 truncate">{language.t("supervision.completion.status")}</span>
                    <Show when={completion()}>
                      <span class="truncate text-[10px] text-v2-text-text-muted">
                        {language.t("supervision.completion.state." + completion()!.state)}
                      </span>
                    </Show>
                    <Icon name="chevron-down" size="small"
                      class={"size-3 text-v2-icon-icon-muted transition-transform " + (reviewOpen() ? "rotate-180" : "")} />
                  </button>
                  <Show when={reviewOpen()}>
                    <div data-component="supervision-completion-controls" class="flex flex-col gap-2 px-2.5 pb-2 text-v2-text-text-muted">
                      <p class="text-[10px]">{language.t("supervision.completion.notProof")}</p>
                      <Show when={local()} fallback={
                        <p>{language.t("supervision.completion.localOnly")}</p>
                      }>
                        <div class="flex flex-wrap items-center gap-1.5">
                          <Show when={queued()} fallback={
                            <ButtonV2 size="small" variant="neutral" disabled={busy() || !idle() || !supportedWorker() || !draft() || !target()}
                              onClick={() => setExpanded(!expanded())}>
                              {language.t("supervision.completion.queue")}
                            </ButtonV2>
                          }>
                            <ButtonV2 size="small" variant="neutral" disabled={busy() || !idle()}
                              onClick={() => void runQueued()}>
                              {language.t("supervision.completion.runQueued")}
                            </ButtonV2>
                          </Show>
                          <Show when={completion()?.rootMessageID &&
                            ["not_reviewed", "review_pending", "objected", "no_objection", "unavailable", "outcome_unknown"].includes(completion()!.state)}>
                            <ButtonV2 size="small" variant="ghost" disabled={busy()} onClick={() => void reduce("revoke")}>
                              {language.t("supervision.completion.revoke")}
                            </ButtonV2>
                          </Show>
                          <Show when={completion()?.state === "objected" && completion()?.correction !== "promoted"}>
                            <ButtonV2 size="small" variant="ghost" disabled={busy()} onClick={() => void reduce("end")}>
                              {language.t("supervision.completion.end")}
                            </ButtonV2>
                          </Show>
                        </div>
                        <Show when={!queued() && !supportedWorker()}>
                          <p>{language.t("supervision.completion.unsupportedWorker")}</p>
                        </Show>
                        <Show when={!queued() && (!idle() || !draft())}>
                          <p>{language.t("supervision.completion.queueUnavailable")}</p>
                        </Show>
                        <Show when={expanded() && !queued()}>
                          <p class="text-[10px]">{language.t("supervision.completion.queueHelp")}</p>
                          <textarea rows={3} class="w-full rounded-md border border-v2-border-border-muted bg-v2-background-bg-base px-2 py-1 text-[11px] text-v2-text-text-base"
                            aria-label={language.t("supervision.completion.criteria")}
                            placeholder={language.t("supervision.completion.criteria")}
                            value={criteria()} onInput={(event) => setCriteria(event.currentTarget.value)}
                            disabled={busy()} />
                          <label class="flex items-center gap-2">
                            <input type="checkbox" checked={correction()} disabled={busy()}
                              onChange={(event) => setCorrection(event.currentTarget.checked)} />
                            {language.t("supervision.completion.oneCorrection")}
                          </label>
                          <div class="flex justify-end">
                            <ButtonV2 size="small" variant="neutral"
                              disabled={busy() || !idle() || !supportedWorker() || !draft() || !reviewCriteria(criteria()) || !target()}
                              onClick={() => void queue()}>
                              {language.t("supervision.completion.confirmQueue")}
                            </ButtonV2>
                          </div>
                        </Show>
                      </Show>
                    </div>
                  </Show>
                </section>
              </Show>
            </Show>
          </div>

          <div class="flex h-9 shrink-0 items-center gap-2 border-t border-v2-border-border-muted bg-v2-background-bg-layer-01 px-2.5">
            <span class="min-w-0 flex-1 truncate text-[10px] text-v2-text-text-faint">
              {language.t("supervision.shelf.softSteerOnly")}
            </span>
            <ButtonV2 size="small" variant={current()?.enabled ? "ghost" : "neutral"} disabled={busy()}
              data-action="supervision-toggle" onClick={() => void toggle()}>
              {current()?.enabled
                ? language.t("supervision.shelf.disable")
                : language.t("supervision.shelf.enable")}
            </ButtonV2>
          </div>
        </div>
      </Popover>
    </div>
  )
}
