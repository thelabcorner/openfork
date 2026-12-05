import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { Tag } from "@opencode-ai/ui/v2/badge-v2"
import { Icon } from "@opencode-ai/ui/v2/icon"
import { IconButtonV2 } from "@opencode-ai/ui/v2/icon-button-v2"
import { Spinner } from "@opencode-ai/ui/spinner"
import { SelectV2 } from "@opencode-ai/ui/v2/select-v2"
import { Switch } from "@opencode-ai/ui/v2/switch-v2"
import { TextInputV2 } from "@opencode-ai/ui/v2/text-input-v2"
import { For, Show, createMemo, onCleanup, onMount, type Accessor } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { providerModelID, splitModelIDForProvider } from "@/utils/model-account-identity"
import {
  isOxpPlatform,
  type OxpAgentCatalog,
  type OxpAttachmentSaveInput,
  type OxpAttachmentView,
  type OxpConnectionState,
  type OxpDesktopState,
  type OxpGrant,
  type OxpLifecycle,
} from "@/oxp/platform"
import { showToast } from "@/utils/toast"
import { SettingsListV2 } from "./parts/list"
import { SettingsModelPickerV2 } from "./parts/model-picker"
import { SettingsRowV2 } from "./parts/row"
import "./settings-v2.css"
import { sectionsForTab, type SettingsSection } from "./sections"
import { useSettingsSectionScroll } from "./section-scroll"

type BusyAction =
  | "enabled"
  | "connection"
  | "root-add"
  | "openai-key"
  | "openai-key-reset"
  | "attachment-save"
  | "attachment-secret"
  | "attachment-delete"
  | "attachment-connect"
  | "attachment-disconnect"
  | "migration"
  | "worker-default-model"
  | "worker-agent-catalog"
  | "worker-default-agent"
  | "diagnostics"
  | `root:${string}`
  | `grant:${keyof OxpGrant}`
  | `lifecycle:${keyof OxpLifecycle}`

type OxpAttachmentDraft = {
  id?: string
  kind: OxpAttachmentView["kind"]
  label: string
  tunnelID: string
  hostname: string
  autoConnect: boolean
}

const activeAugmentationRows = [
  ["read", "settings.oxp.capability.read.title", "settings.oxp.capability.read.description"],
  ["code", "settings.oxp.capability.code.title", "settings.oxp.capability.code.description"],
  ["automation", "settings.oxp.capability.automation.title", "settings.oxp.capability.automation.description"],
  ["write", "settings.oxp.capability.write.title", "settings.oxp.capability.write.description"],
  ["process", "settings.oxp.capability.process.title", "settings.oxp.capability.process.description"],
  ["git", "settings.oxp.capability.git.title", "settings.oxp.capability.git.description"],
  ["integrations", "settings.oxp.capability.integrations.title", "settings.oxp.capability.integrations.description"],
  [
    "ofxpManagement",
    "settings.oxp.capability.ofxpManagement.title",
    "settings.oxp.capability.ofxpManagement.description",
  ],
  ["browser", "settings.oxp.capability.browser.title", "settings.oxp.capability.browser.description"],
  ["filesReceive", "settings.oxp.capability.filesReceive.title", "settings.oxp.capability.filesReceive.description"],
  ["filesSend", "settings.oxp.capability.filesSend.title", "settings.oxp.capability.filesSend.description"],
] as const

const lifecycleRows = [
  ["launchAtLogin", "settings.oxp.lifecycle.launchAtLogin.title", "settings.oxp.lifecycle.launchAtLogin.description"],
  ["startHidden", "settings.oxp.lifecycle.startHidden.title", "settings.oxp.lifecycle.startHidden.description"],
  ["closeToTray", "settings.oxp.lifecycle.closeToTray.title", "settings.oxp.lifecycle.closeToTray.description"],
] as const

function connectionLabel(language: ReturnType<typeof useLanguage>, state: OxpDesktopState["tunnel"]["state"]) {
  if (state === "starting") return language.t("settings.oxp.connection.state.starting")
  if (state === "connected") return language.t("settings.oxp.connection.state.connected")
  if (state === "offline") return language.t("settings.oxp.connection.state.offline")
  if (state === "auth-failed") return language.t("settings.oxp.connection.state.authFailed")
  if (state === "unavailable") return language.t("settings.oxp.connection.state.unavailable")
  return language.t("settings.oxp.connection.state.disconnected")
}

function formatWhen(language: ReturnType<typeof useLanguage>, value: number | undefined) {
  if (!value) return language.t("settings.oxp.never")
  return new Intl.DateTimeFormat(language.intl(), { dateStyle: "medium", timeStyle: "short" }).format(value)
}

export function summarizeOxpAttachments(attachments: readonly OxpAttachmentView[]) {
  const total = attachments.length
  const active = attachments.filter((attachment) => isOxpAttachmentActive(attachment.state)).length
  if (attachments.some((attachment) => attachment.state === "connected"))
    return { state: "connected" as const, active, total }
  if (attachments.some((attachment) => attachment.state === "starting"))
    return { state: "starting" as const, active, total }
  if (attachments.some((attachment) => attachment.state === "offline"))
    return { state: "offline" as const, active, total }
  if (attachments.some((attachment) => attachment.state === "auth-failed"))
    return { state: "auth-failed" as const, active, total }
  if (attachments.some((attachment) => attachment.state === "unavailable"))
    return { state: "unavailable" as const, active, total }
  return { state: "disconnected" as const, active, total }
}

export function isOxpAttachmentActive(state: OxpConnectionState) {
  return state === "starting" || state === "connected" || state === "offline"
}

export function isOxpAttachmentConnectable(attachment: OxpAttachmentView) {
  if (!attachment.credentialPresent) return false
  return attachment.kind === "openai" ? Boolean(attachment.tunnelID) : true
}

export function canSaveOxpAttachmentDraft(
  kind: OxpAttachmentView["kind"],
  values: { tunnelID: string; hostname: string },
  tokenEntered: boolean,
  credentialPresent = false,
) {
  if (kind === "openai") return Boolean(values.tunnelID.trim())
  return Boolean(values.hostname.trim() || tokenEntered || credentialPresent)
}

export function oxpAttachmentIdentifier(attachment: OxpAttachmentView) {
  return attachment.kind === "openai" ? attachment.tunnelID : attachment.hostname
}

export function verifiedOxpAttachmentUrl(attachment: OxpAttachmentView): string | undefined {
  if (attachment.kind !== "cloudflare" || attachment.state !== "connected" || !attachment.publicUrl) return undefined
  try {
    const url = new URL(attachment.publicUrl)
    if (url.protocol !== "https:" || url.username || url.password) return undefined
    if (url.hostname !== attachment.hostname || !url.pathname.startsWith("/mcp/")) return undefined
    return attachment.publicUrl
  } catch {
    return undefined
  }
}

function attachmentErrorMessage(language: ReturnType<typeof useLanguage>, error: unknown) {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : ""
  switch (message) {
    case "OXP_ATTACHMENT_DUPLICATE_TUNNEL_ID":
      return language.t("settings.oxp.attachments.error.duplicateTunnel")
    case "OXP_ATTACHMENT_DUPLICATE_HOSTNAME":
      return language.t("settings.oxp.attachments.error.duplicateHostname")
    case "OXP_ATTACHMENTS_LIMIT":
      return language.t("settings.oxp.attachments.error.limit")
    case "OXP_ATTACHMENT_NOT_FOUND":
      return language.t("settings.oxp.attachments.error.notFound")
    case "OXP_ATTACHMENTS_VERSION_UNSUPPORTED":
    case "OXP_ATTACHMENTS_FILE_TOO_LARGE":
      return language.t("settings.oxp.attachments.error.malformed")
    case "OXP_ATTACHMENT_INVALID":
    case "OXP_ATTACHMENT_KIND_MISMATCH":
    case "OXP_ATTACHMENT_KIND_INVALID":
    case "OXP_ATTACHMENT_TUNNEL_ID_INVALID":
    case "OXP_ATTACHMENT_HOSTNAME_INVALID":
    case "OXP_ATTACHMENT_DUPLICATE_ID":
      return language.t("settings.oxp.attachments.error.invalid")
    default:
      return message.startsWith("OXP_ATTACHMENT") ? language.t("settings.oxp.attachments.error") : undefined
  }
}

export const SettingsOxpV2 = (props: { section?: Accessor<SettingsSection | undefined> }) => {
  const language = useLanguage()
  const platform = usePlatform()
  const api = isOxpPlatform(platform.oxp) ? platform.oxp : undefined
  const activeSection = () => props.section?.() ?? "connection"
  const headerRef = useSettingsSectionScroll(activeSection)
  const sectionTitle = () => {
    const entry = sectionsForTab("oxp").find((item) => item.id === activeSection())
    return entry?.labelKey ? language.t(entry.labelKey) : (entry?.label ?? language.t("settings.oxp.nav"))
  }
  const [store, setStore] = createStore<{
    state?: OxpDesktopState
    loading: boolean
    error?: string
    busy?: BusyAction
    attachmentBusyID?: string
    attachmentDraft?: OxpAttachmentDraft
    attachmentTokenEntered: boolean
    editingRootID?: string
    rootAlias: string
    agentRootID: string
    agentCatalog?: OxpAgentCatalog
  }>({
    loading: true,
    attachmentTokenEntered: false,
    rootAlias: "",
    agentRootID: "",
  })
  let disposed = false
  let unsubscribe: (() => void) | undefined
  let apiKeyInput: HTMLInputElement | undefined
  const attachmentTokenInputs = new Map<string, HTMLInputElement>()

  const discardAttachmentTokenInput = (draft: OxpAttachmentDraft | undefined) => {
    if (!draft) return
    const key = `draft:${draft.id ?? draft.kind}`
    const input = attachmentTokenInputs.get(key)
    if (input) input.value = ""
    attachmentTokenInputs.delete(key)
  }

  const apply = (next: OxpDesktopState) => {
    if (disposed) return
    if (store.state && next.stateRevision < store.state.stateRevision) return
    setStore("state", next)
    setStore("error", undefined)
    if (store.agentRootID && !next.roots.some((root) => root.id === store.agentRootID)) {
      setStore("agentRootID", "")
      setStore("agentCatalog", undefined)
    }
  }

  onMount(() => {
    if (!api) {
      setStore({ loading: false, error: language.t("settings.oxp.unavailable") })
      return
    }
    void api.getState().then(
      (next) => {
        apply(next)
        setStore("loading", false)
      },
      () => {
        if (disposed) return
        setStore({ loading: false, error: language.t("settings.oxp.loadFailed") })
      },
    )
    void Promise.resolve(api.subscribe(apply)).then(
      (stop) => {
        if (disposed) stop()
        else unsubscribe = stop
      },
      (error) => {
        if (disposed) return
        showToast({
          variant: "error",
          title: language.t("settings.oxp.actionFailed"),
          description: error instanceof Error ? error.message : language.t("settings.oxp.loadFailed"),
        })
      },
    )
  })

  onCleanup(() => {
    disposed = true
    unsubscribe?.()
  })

  const run = async (busy: BusyAction, action: () => Promise<OxpDesktopState>) => {
    if (!api || store.busy) return false
    setStore("busy", busy)
    try {
      apply(await action())
      return true
    } catch (error) {
      try {
        apply(await api.getState())
      } catch {
        // Keep the original action error visible; best-effort refresh only
        // prevents stale renderer projections from hiding recovery affordances.
      }
      showToast({
        variant: "error",
        title: language.t("settings.oxp.actionFailed"),
        description: attachmentErrorMessage(language, error) ?? (error instanceof Error ? error.message : undefined),
      })
      return false
    } finally {
      if (!disposed) setStore("busy", undefined)
    }
  }

  const state = () => store.state
  const attachmentSummary = createMemo(() => summarizeOxpAttachments(state()?.attachments ?? []))
  const capabilityCount = createMemo(() => {
    const grant = state()?.grant
    if (!grant) return 0
    return activeAugmentationRows.reduce((count, [key]) => count + Number(grant[key] === true), 0)
  })
  const agentSupportCount = createMemo(() => {
    const grant = state()?.grant
    if (!grant) return 0
    return (
      Number(grant.sessionSupervision !== "none") +
      Number(grant.requestSupervision) +
      Number(grant.delegation !== "disabled") +
      Number(grant.nestedDelegation)
    )
  })

  const workerDefaultModel = createMemo(() => state()?.workerPolicy.defaultModel)
  const workerDefaultModelPickerValue = createMemo(() => {
    const value = workerDefaultModel()
    if (!value) return undefined
    return {
      providerID: value.providerID,
      modelID: providerModelID(value.modelID, value.providerID, value.accountID),
    }
  })
  const workerAgentRootOptions = createMemo(() => [
    {
      id: "",
      label: language.t("settings.oxp.agentSupport.defaultAgent.chooseRoot"),
    },
    ...(state()?.roots ?? []).map((root) => ({
      id: root.id,
      label: `/${root.alias}`,
    })),
  ])
  const workerAgentRoot = createMemo(
    () => workerAgentRootOptions().find((option) => option.id === store.agentRootID) ?? workerAgentRootOptions()[0],
  )
  const scopedWorkerAgentPolicy = createMemo(() => {
    const policy = state()?.workerPolicy
    if (!policy || !store.agentRootID) return
    const scoped = policy.agentRoots?.find((entry) => entry.rootID === store.agentRootID)
    if (scoped) return scoped
    if (policy.agentRoots === undefined) {
      return {
        rootID: store.agentRootID,
        agents: policy.agents,
        ...(policy.defaultAgent ? { defaultAgent: policy.defaultAgent } : {}),
      }
    }
  })
  const workerDefaultAgent = createMemo(() => scopedWorkerAgentPolicy()?.defaultAgent)
  const workerAgentOptions = createMemo(() => [
    {
      id: "",
      label: language.t("settings.oxp.agentSupport.defaultAgent.none"),
    },
    ...(store.agentCatalog?.agents ?? []).map((agent) => ({
      id: agent.id,
      label:
        agent.id === store.agentCatalog?.nativeDefaultAgent
          ? `${agent.id} (${language.t("settings.oxp.agentSupport.defaultAgent.native")})`
          : agent.id,
    })),
  ])
  const workerAgentOption = createMemo(
    () => workerAgentOptions().find((option) => option.id === (workerDefaultAgent() ?? "")) ?? workerAgentOptions()[0],
  )

  const sessionScopeOptions = createMemo(() => [
    { id: "approved-roots" as const, label: language.t("settings.oxp.agentSupport.sessions.scope.roots") },
    { id: "all-native" as const, label: language.t("settings.oxp.agentSupport.sessions.scope.all") },
  ])
  const sessionScope = createMemo(() =>
    sessionScopeOptions().find((option) => option.id === state()?.grant.sessionSupervision),
  )

  const setSessionScope = (scope: "approved-roots" | "all-native") => {
    if (!api || !state()) return
    void run("grant:sessionSupervision", () => api.setGrant({ sessionSupervision: scope }))
  }

  const setGrant = (key: keyof OxpGrant, value: boolean) => {
    const current = state()
    if (!api || !current) return
    const patch: Partial<OxpGrant> = {}
    if (key === "sessionSupervision") {
      patch.sessionSupervision = value ? "approved-roots" : "none"
      if (!value) patch.requestSupervision = false
    } else if (key === "delegation") {
      patch.delegation = value ? "spawn" : "disabled"
      if (!value) patch.nestedDelegation = false
    } else Object.assign(patch, { [key]: value })
    void run(`grant:${key}`, () => api.setGrant(patch))
  }

  const setLifecycle = (key: keyof OxpLifecycle, value: boolean) => {
    if (!api) return
    void run(`lifecycle:${key}`, () => api.setLifecycle({ [key]: value }))
  }

  const setWorkerDefaultModel = (value: { providerID: string; modelID: string } | undefined) => {
    if (!api || store.busy) return
    if (!value) {
      void run("worker-default-model", () => api.setWorkerDefaultModel())
      return
    }
    const split = splitModelIDForProvider(value.modelID, value.providerID)
    void run("worker-default-model", () =>
      api.setWorkerDefaultModel({
        providerID: value.providerID,
        modelID: split.baseModelID,
        ...(split.accountID ? { accountID: split.accountID } : {}),
      }),
    )
  }

  const loadWorkerAgentRoot = async (rootID: string) => {
    if (!api || store.busy) return
    setStore("agentRootID", rootID)
    setStore("agentCatalog", undefined)
    if (!rootID) return
    setStore("busy", "worker-agent-catalog")
    try {
      const catalog = await api.listWorkerAgents(rootID)
      if (!disposed && store.agentRootID === rootID) {
        setStore("agentCatalog", catalog)
      }
    } catch (error) {
      showToast({
        variant: "error",
        title: language.t("settings.oxp.actionFailed"),
        description: error instanceof Error ? error.message : undefined,
      })
    } finally {
      if (!disposed) setStore("busy", undefined)
    }
  }

  const setWorkerDefaultAgent = (agent: string | undefined) => {
    if (!api || !store.agentRootID || store.busy) return
    void run("worker-default-agent", () => api.setWorkerDefaultAgent(store.agentRootID, agent))
  }

  const runAttachment = (busy: BusyAction, id: string, action: () => Promise<OxpDesktopState>) => {
    if (!api || store.busy) return Promise.resolve(false)
    setStore("attachmentBusyID", id)
    return run(busy, action).finally(() => {
      if (!disposed && store.attachmentBusyID === id) setStore("attachmentBusyID", undefined)
    })
  }

  const startAttachment = (kind: OxpAttachmentView["kind"]) => {
    if (store.busy) return
    discardAttachmentTokenInput(store.attachmentDraft)
    setStore({
      attachmentTokenEntered: false,
      attachmentDraft: { kind, label: "", tunnelID: "", hostname: "", autoConnect: false },
    })
  }

  const editAttachment = (attachment: OxpAttachmentView) => {
    if (store.busy) return
    discardAttachmentTokenInput(store.attachmentDraft)
    setStore({
      attachmentTokenEntered: false,
      attachmentDraft: {
        id: attachment.id,
        kind: attachment.kind,
        label: attachment.label,
        tunnelID: attachment.kind === "openai" ? attachment.tunnelID : "",
        hostname: attachment.kind === "cloudflare" ? attachment.hostname : "",
        autoConnect: attachment.autoConnect,
      },
    })
  }

  const cancelAttachment = () => {
    discardAttachmentTokenInput(store.attachmentDraft)
    setStore({ attachmentDraft: undefined, attachmentTokenEntered: false })
  }

  const updateAttachmentDraft = (patch: Partial<OxpAttachmentDraft>) => {
    setStore("attachmentDraft", (draft) => (draft ? { ...draft, ...patch } : draft))
  }

  const saveAttachmentDraft = () => {
    const draft = store.attachmentDraft
    if (!api || !draft || store.busy) return
    const tunnelID = draft.tunnelID.trim()
    const hostname = draft.hostname.trim()
    const key = `draft:${draft.id ?? draft.kind}`
    const token = attachmentTokenInputs.get(key)?.value.trim()
    const credentialPresent = draft.id
      ? state()?.attachments.some((attachment) => attachment.id === draft.id && attachment.credentialPresent) === true
      : false
    if (!canSaveOxpAttachmentDraft(draft.kind, { tunnelID, hostname }, Boolean(token), credentialPresent)) return
    const label = draft.label.trim() || language.t(`settings.oxp.attachments.kind.${draft.kind}`)
    const input: OxpAttachmentSaveInput =
      draft.kind === "openai"
        ? { ...(draft.id ? { id: draft.id } : {}), kind: "openai", label, autoConnect: draft.autoConnect, tunnelID }
        : {
            ...(draft.id ? { id: draft.id } : {}),
            kind: "cloudflare",
            label,
            autoConnect: draft.autoConnect,
            hostname,
            ...(token ? { tunnelToken: token } : {}),
          }
    void runAttachment("attachment-save", draft.id ?? draft.kind, () => api.saveAttachment(input)).then((saved) => {
      if (!saved) return
      attachmentTokenInputs.delete(key)
      setStore({ attachmentDraft: undefined, attachmentTokenEntered: false })
      showToast({ variant: "success", icon: "check", title: language.t("settings.oxp.attachments.saved") })
    })
  }

  const clearAttachmentSecret = (attachmentID: string) => {
    if (!api || store.busy) return
    void runAttachment("attachment-secret", attachmentID, () => api.clearAttachmentSecret(attachmentID)).then(
      (saved) => {
        if (!saved) return
        const input = attachmentTokenInputs.get(`draft:${attachmentID}`)
        if (input) input.value = ""
        attachmentTokenInputs.delete(`draft:${attachmentID}`)
        setStore("attachmentTokenEntered", false)
        showToast({ variant: "success", icon: "check", title: language.t("settings.oxp.attachments.secretCleared") })
      },
    )
  }

  const deleteAttachment = (attachment: OxpAttachmentView) => {
    if (!api || store.busy) return
    if (!window.confirm(language.t("settings.oxp.attachments.deleteConfirm", { name: attachment.label }))) return
    void runAttachment("attachment-delete", attachment.id, () => api.deleteAttachment(attachment.id)).then((saved) => {
      if (!saved) return
      if (store.attachmentDraft?.id === attachment.id) cancelAttachment()
      showToast({ variant: "success", icon: "check", title: language.t("settings.oxp.attachments.deleted") })
    })
  }

  const setAttachmentAutoConnect = (attachment: OxpAttachmentView, autoConnect: boolean) => {
    if (!api || store.busy) return
    const input: OxpAttachmentSaveInput =
      attachment.kind === "openai"
        ? { id: attachment.id, kind: "openai", label: attachment.label, tunnelID: attachment.tunnelID, autoConnect }
        : { id: attachment.id, kind: "cloudflare", label: attachment.label, hostname: attachment.hostname, autoConnect }
    void runAttachment("attachment-save", attachment.id, () => api.saveAttachment(input))
  }

  const toggleAttachmentConnection = (attachment: OxpAttachmentView) => {
    if (!api || store.busy) return
    const active = isOxpAttachmentActive(attachment.state)
    void runAttachment(active ? "attachment-disconnect" : "attachment-connect", attachment.id, () =>
      active ? api.disconnectAttachment(attachment.id) : api.connectAttachment(attachment.id),
    )
  }

  const copyAttachmentUrl = (url: string) => {
    void navigator.clipboard
      .writeText(url)
      .then(() =>
        showToast({ variant: "success", icon: "check", title: language.t("settings.oxp.attachments.copiedUrl") }),
      )
      .catch(() => showToast({ variant: "error", title: language.t("settings.oxp.actionFailed") }))
  }

  const saveApiKey = () => {
    if (!api || !apiKeyInput) return
    const secureStorage = state()?.secureStorage
    if (!secureStorage?.available || secureStorage.credentialState === "unreadable") return
    const value = apiKeyInput.value.trim()
    if (!value) return
    apiKeyInput.value = ""
    void run("openai-key", () => api.setOpenAiApiKey(value)).then((saved) => {
      if (saved) showToast({ variant: "success", icon: "check", title: language.t("settings.oxp.openai.apiKeySaved") })
    })
  }

  const resetUnreadableCredentialStore = () => {
    if (!api) return
    void run("openai-key-reset", () => api.resetUnreadableCredentialStore()).then((reset) => {
      if (reset) {
        showToast({
          variant: "success",
          icon: "check",
          title: language.t("settings.oxp.openai.apiKey.resetSuccess"),
        })
      }
    })
  }

  const manualImportLocalMcp = () => {
    if (!api) return
    void run("migration", () => api.importLocalMcp()).then((imported) => {
      if (imported) {
        showToast({
          variant: "success",
          icon: "check",
          title: language.t("settings.oxp.migration.importedToast"),
        })
      }
    })
  }

  const autoImportLocalMcp = () => {
    if (!api) return
    void run("migration", () => api.autoImportLocalMcp()).then((imported) => {
      if (imported) {
        showToast({
          variant: "success",
          icon: "check",
          title: language.t("settings.oxp.migration.importedToast"),
        })
      }
    })
  }

  const retireLocalMcp = () => {
    if (!api) return
    void run("migration", () => api.retireLocalMcp()).then((retired) => {
      if (retired) {
        showToast({
          variant: "success",
          icon: "check",
          title: language.t("settings.oxp.migration.retiredToast"),
        })
      }
    })
  }

  const editRoot = (rootID: string, alias: string) => {
    setStore("editingRootID", rootID)
    setStore("rootAlias", alias)
  }

  const cancelRootEdit = () => {
    setStore("editingRootID", undefined)
    setStore("rootAlias", "")
  }

  const saveRootAlias = (rootID: string) => {
    if (!api) return
    const alias = store.rootAlias.trim()
    if (!alias) return
    void run(`root:${rootID}`, () => api.renameRoot(rootID, alias)).then((saved) => {
      if (saved) cancelRootEdit()
    })
  }

  return (
    <>
      <div ref={headerRef} class="settings-v2-tab-header settings-v2-subsection-header settings-v2-oxp-header">
        <div class="settings-v2-tab-header-row">
          <div class="settings-v2-oxp-title-group">
            <div class="settings-v2-oxp-title-stack">
              <div class="settings-v2-subsection-parent">
                {language.t("settings.oxp.nav")} · {language.t("settings.oxp.badge")}
              </div>
              <h2 class="settings-v2-tab-title">{sectionTitle()}</h2>
            </div>
          </div>
          <Show when={state()}>
            {(current) => (
              <div class="settings-v2-oxp-master-toggle">
                <span>{language.t("settings.oxp.enabled")}</span>
                <Switch
                  checked={current().enabled}
                  disabled={!!store.busy}
                  onChange={(enabled) => api && void run("enabled", () => api.setEnabled(enabled))}
                />
              </div>
            )}
          </Show>
        </div>
        <Show when={activeSection() === "connection"}>
          <p class="settings-v2-oxp-intro">{language.t("settings.oxp.description")}</p>
        </Show>
      </div>

      <div class="settings-v2-tab-body settings-v2-subsection-body settings-v2-oxp">
        <Show
          when={!store.loading}
          fallback={
            <div class="settings-v2-oxp-loading">
              <Spinner class="size-4" />
              {language.t("common.loading")}
            </div>
          }
        >
          <Show
            when={state()}
            fallback={
              <div class="settings-v2-oxp-error">
                <Icon name="warning" />
                {store.error ?? language.t("settings.oxp.loadFailed")}
              </div>
            }
          >
            {(current) => (
              <>
                <Show when={activeSection() === "connection"}>
                  <section class="settings-v2-oxp-hero" data-state={attachmentSummary().state}>
                    <div class="settings-v2-oxp-hero-main">
                      <div class="settings-v2-oxp-status-mark" aria-hidden="true">
                        <span class="settings-v2-oxp-status-dot" />
                        <Icon name="globe" size="large" />
                      </div>
                      <div class="settings-v2-oxp-hero-copy">
                        <div class="settings-v2-oxp-hero-eyebrow">
                          {language.t("settings.oxp.connection.title")} ·{" "}
                          {current().endpoint.state === "ready"
                            ? language.t("settings.oxp.endpoint.ready")
                            : language.t("settings.oxp.endpoint.notReady")}
                        </div>
                        <div class="settings-v2-oxp-hero-title">
                          {connectionLabel(language, attachmentSummary().state)}
                        </div>
                        <div class="settings-v2-oxp-hero-detail">
                          {current().attachments.length > 0
                            ? language.t("settings.oxp.attachments.summary", {
                                active: attachmentSummary().active,
                                total: attachmentSummary().total,
                              })
                            : language.t("settings.oxp.connection.defaultDetail")}
                        </div>
                      </div>
                    </div>
                    <div class="settings-v2-oxp-hero-stats">
                      <div>
                        <strong>{current().roots.length}</strong>
                        <span>{language.t("settings.oxp.stat.folders")}</span>
                      </div>
                      <div>
                        <strong>
                          {capabilityCount()}/{activeAugmentationRows.length}
                        </strong>
                        <span>{language.t("settings.oxp.stat.capabilities")}</span>
                      </div>
                      <div>
                        <strong>{agentSupportCount()}/4</strong>
                        <span>{language.t("settings.oxp.stat.agentSupport")}</span>
                      </div>
                      <div>
                        <strong>{current().metrics.calls.toLocaleString()}</strong>
                        <span>{language.t("settings.oxp.stat.calls")}</span>
                      </div>
                    </div>
                  </section>
                </Show>
                <Show when={activeSection() === "folders"}>
                  <div class="settings-v2-section">
                    <div class="settings-v2-oxp-section-heading">
                      <div>
                        <h3 class="settings-v2-section-title">{language.t("settings.oxp.folders.title")}</h3>
                        <p>{language.t("settings.oxp.folders.description")}</p>
                      </div>
                      <ButtonV2
                        size="small"
                        variant="outline"
                        icon="folder-add-left"
                        disabled={!!store.busy}
                        onClick={() => api && void run("root-add", () => api.addRoot())}
                      >
                        {language.t("settings.oxp.folders.add")}
                      </ButtonV2>
                    </div>
                    <Show
                      when={current().roots.length > 0}
                      fallback={
                        <div class="settings-v2-oxp-empty">
                          <Icon name="folder" />
                          <strong>{language.t("settings.oxp.folders.empty")}</strong>
                          <span>{language.t("settings.oxp.folders.emptyDescription")}</span>
                        </div>
                      }
                    >
                      <SettingsListV2>
                        <For each={current().roots}>
                          {(root) => (
                            <div class="settings-v2-oxp-root-row">
                              <div class="settings-v2-oxp-root-lead">
                                <span
                                  class="settings-v2-oxp-root-status"
                                  data-available={root.available ? "true" : "false"}
                                />
                                <div class="settings-v2-oxp-root-copy">
                                  <Show
                                    when={store.editingRootID === root.id}
                                    fallback={
                                      <div class="flex min-w-0 items-center gap-2">
                                        <span class="settings-v2-oxp-root-name">/{root.alias}</span>
                                        <Show when={root.managedByProject}>
                                          <Tag>{language.t("settings.oxp.folders.projectManaged")}</Tag>
                                        </Show>
                                      </div>
                                    }
                                  >
                                    <div class="settings-v2-oxp-root-editor">
                                      <span aria-hidden="true">/</span>
                                      <TextInputV2
                                        type="text"
                                        appearance="base"
                                        value={store.rootAlias}
                                        onInput={(event) => setStore("rootAlias", event.currentTarget.value)}
                                        onKeyDown={(event) => {
                                          if (event.key === "Enter") saveRootAlias(root.id)
                                          if (event.key === "Escape") cancelRootEdit()
                                        }}
                                        spellcheck={false}
                                        autocorrect="off"
                                        autocomplete="off"
                                        autocapitalize="off"
                                        aria-label={language.t("settings.oxp.folders.alias")}
                                      />
                                      <ButtonV2
                                        size="small"
                                        variant="outline"
                                        disabled={!!store.busy}
                                        onClick={() => saveRootAlias(root.id)}
                                      >
                                        {language.t("common.save")}
                                      </ButtonV2>
                                      <ButtonV2
                                        size="small"
                                        variant="ghost-muted"
                                        disabled={!!store.busy}
                                        onClick={cancelRootEdit}
                                      >
                                        {language.t("common.cancel")}
                                      </ButtonV2>
                                    </div>
                                  </Show>
                                  <bdi class="settings-v2-oxp-root-path" dir="auto">
                                    {root.path}
                                  </bdi>
                                </div>
                              </div>
                              <div class="settings-v2-oxp-root-actions">
                                <IconButtonV2
                                  type="button"
                                  size="small"
                                  variant="ghost-muted"
                                  icon={<Icon name="edit" size="small" />}
                                  aria-label={language.t("settings.oxp.folders.rename")}
                                  title={language.t("settings.oxp.folders.rename")}
                                  disabled={!!store.busy}
                                  onClick={() => editRoot(root.id, root.alias)}
                                />
                                <IconButtonV2
                                  type="button"
                                  size="small"
                                  variant="ghost-muted"
                                  icon={<Icon name="folder" size="small" />}
                                  aria-label={language.t("settings.oxp.folders.reveal")}
                                  title={language.t("settings.oxp.folders.reveal")}
                                  onClick={() => void api?.revealRoot(root.id)}
                                />
                                <IconButtonV2
                                  type="button"
                                  size="small"
                                  variant="ghost-muted"
                                  icon={<Icon name="trash" size="small" class="!text-v2-state-fg-danger" />}
                                  aria-label={
                                    root.managedByProject
                                      ? language.t("settings.oxp.folders.projectManaged")
                                      : language.t("settings.oxp.folders.remove")
                                  }
                                  title={
                                    root.managedByProject
                                      ? language.t("settings.oxp.folders.projectManagedDescription")
                                      : language.t("settings.oxp.folders.remove")
                                  }
                                  disabled={!!store.busy || root.managedByProject}
                                  onClick={() => api && void run(`root:${root.id}`, () => api.removeRoot(root.id))}
                                />
                              </div>
                            </div>
                          )}
                        </For>
                      </SettingsListV2>
                    </Show>
                  </div>
                </Show>
                <Show when={activeSection() === "permissions"}>
                  <div class="settings-v2-section">
                    <div class="settings-v2-oxp-section-heading">
                      <div>
                        <h3 class="settings-v2-section-title">{language.t("settings.oxp.capabilities.title")}</h3>
                        <p>{language.t("settings.oxp.capabilities.description")}</p>
                      </div>
                    </div>
                    <SettingsListV2>
                      <For each={activeAugmentationRows}>
                        {([key, title, description]) => (
                          <SettingsRowV2 title={language.t(title)} description={language.t(description)}>
                            <Switch
                              checked={current().grant[key] === true}
                              disabled={!!store.busy}
                              onChange={(value) => setGrant(key, value)}
                            />
                          </SettingsRowV2>
                        )}
                      </For>
                    </SettingsListV2>
                  </div>
                </Show>
                <Show when={activeSection() === "migration"}>
                  <div class="settings-v2-section">
                    <div class="settings-v2-oxp-section-heading">
                      <div>
                        <h3 class="settings-v2-section-title">{language.t("settings.oxp.migration.title")}</h3>
                        <p>{language.t("settings.oxp.migration.description")}</p>
                      </div>
                      <Show when={current().migration.imported}>
                        <Tag>
                          {current().migration.retired
                            ? language.t("settings.oxp.migration.state.retired")
                            : language.t("settings.oxp.migration.state.imported")}
                        </Tag>
                      </Show>
                    </div>
                    <SettingsListV2>
                      <SettingsRowV2
                        title={language.t("settings.oxp.migration.import.title")}
                        description={language.t("settings.oxp.migration.import.description")}
                      >
                        <div class="flex items-center gap-2">
                          <ButtonV2
                            size="small"
                            variant="contrast"
                            disabled={!!store.busy}
                            onClick={autoImportLocalMcp}
                          >
                            {language.t("settings.oxp.migration.import.auto")}
                          </ButtonV2>
                          <ButtonV2
                            size="small"
                            variant="outline"
                            disabled={!!store.busy}
                            onClick={manualImportLocalMcp}
                          >
                            {language.t("settings.oxp.migration.import.manual")}
                          </ButtonV2>
                        </div>
                      </SettingsRowV2>
                      <SettingsRowV2
                        title={language.t("settings.oxp.migration.retire.title")}
                        description={
                          current().migration.retired
                            ? language.t("settings.oxp.migration.retire.retired")
                            : current().migration.canRetire
                              ? language.t("settings.oxp.migration.retire.ready")
                              : language.t("settings.oxp.migration.retire.blocked")
                        }
                      >
                        <ButtonV2
                          size="small"
                          variant="outline"
                          disabled={!!store.busy || !current().migration.canRetire}
                          onClick={retireLocalMcp}
                        >
                          {language.t("settings.oxp.migration.retire.action")}
                        </ButtonV2>
                      </SettingsRowV2>
                    </SettingsListV2>
                  </div>
                </Show>
                <Show when={activeSection() === "agents"}>
                  <div class="settings-v2-section">
                    <div class="settings-v2-oxp-section-heading">
                      <div>
                        <h3 class="settings-v2-section-title">{language.t("settings.oxp.agentSupport.title")}</h3>
                        <p>{language.t("settings.oxp.agentSupport.description")}</p>
                      </div>
                    </div>
                    <SettingsListV2>
                      <SettingsRowV2
                        title={language.t("settings.oxp.agentSupport.globalUsage.title")}
                        description={language.t("settings.oxp.agentSupport.globalUsage.description")}
                      >
                        <Switch
                          checked={current().grant.globalUsageAnalytics}
                          disabled={!!store.busy}
                          onChange={(value) => setGrant("globalUsageAnalytics", value)}
                        />
                      </SettingsRowV2>
                      <SettingsRowV2
                        title={language.t("settings.oxp.agentSupport.sessions.title")}
                        description={language.t("settings.oxp.agentSupport.sessions.description")}
                      >
                        <Switch
                          checked={current().grant.sessionSupervision !== "none"}
                          disabled={!!store.busy}
                          onChange={(value) => setGrant("sessionSupervision", value)}
                        />
                      </SettingsRowV2>
                      <Show when={current().grant.sessionSupervision !== "none"}>
                        <SettingsRowV2
                          title={language.t("settings.oxp.agentSupport.sessions.scope.title")}
                          description={language.t("settings.oxp.agentSupport.sessions.scope.description")}
                        >
                          <SelectV2
                            appearance="inline"
                            data-action="oxp-session-supervision-scope"
                            options={sessionScopeOptions()}
                            current={sessionScope()}
                            value={(option) => option.id}
                            label={(option) => option.label}
                            placement="bottom-end"
                            gutter={6}
                            disabled={!!store.busy}
                            onSelect={(option) => option && setSessionScope(option.id)}
                          />
                        </SettingsRowV2>
                      </Show>
                      <SettingsRowV2
                        title={language.t("settings.oxp.agentSupport.requests.title")}
                        description={language.t("settings.oxp.agentSupport.requests.description")}
                      >
                        <Switch
                          checked={current().grant.requestSupervision}
                          disabled={!!store.busy || current().grant.sessionSupervision === "none"}
                          onChange={(value) => setGrant("requestSupervision", value)}
                        />
                      </SettingsRowV2>
                      <SettingsRowV2
                        title={language.t("settings.oxp.agentSupport.delegation.title")}
                        description={language.t("settings.oxp.agentSupport.delegation.description")}
                      >
                        <Switch
                          checked={current().grant.delegation !== "disabled"}
                          disabled={!!store.busy}
                          onChange={(value) => setGrant("delegation", value)}
                        />
                      </SettingsRowV2>

                      <SettingsRowV2
                        title={language.t("settings.oxp.agentSupport.defaultModel.title")}
                        description={language.t("settings.oxp.agentSupport.defaultModel.description")}
                      >
                        <div class="flex min-w-0 items-center gap-2">
                          <SettingsModelPickerV2
                            value={workerDefaultModelPickerValue()}
                            defaultLabel={language.t("settings.oxp.agentSupport.defaultModel.none")}
                            action="oxp-worker-default-model"
                            onChange={setWorkerDefaultModel}
                          />
                          <Show when={workerDefaultModel()?.accountID}>{(accountID) => <Tag>{accountID()}</Tag>}</Show>
                        </div>
                      </SettingsRowV2>
                      <SettingsRowV2
                        title={language.t("settings.oxp.agentSupport.defaultAgent.title")}
                        description={language.t("settings.oxp.agentSupport.defaultAgent.description")}
                      >
                        <div class="flex min-w-0 items-center gap-2">
                          <SelectV2
                            appearance="inline"
                            data-action="oxp-worker-agent-root"
                            options={workerAgentRootOptions()}
                            current={workerAgentRoot()}
                            placement="bottom-end"
                            gutter={6}
                            value={(option) => option.id}
                            label={(option) => option.label}
                            disabled={!!store.busy || !current().enabled || current().roots.length === 0}
                            onSelect={(option) => option && void loadWorkerAgentRoot(option.id)}
                          />
                          <SelectV2
                            appearance="inline"
                            data-action="oxp-worker-default-agent"
                            options={workerAgentOptions()}
                            current={workerAgentOption()}
                            placement="bottom-end"
                            gutter={6}
                            value={(option) => option.id}
                            label={(option) => option.label}
                            disabled={!!store.busy || !store.agentRootID || !store.agentCatalog}
                            onSelect={(option) => option && setWorkerDefaultAgent(option.id || undefined)}
                          />
                        </div>
                      </SettingsRowV2>
                      <SettingsRowV2
                        title={language.t("settings.oxp.agentSupport.nested.title")}
                        description={language.t("settings.oxp.agentSupport.nested.description")}
                      >
                        <Switch
                          checked={current().grant.nestedDelegation}
                          disabled={!!store.busy || current().grant.delegation === "disabled"}
                          onChange={(value) => setGrant("nestedDelegation", value)}
                        />
                      </SettingsRowV2>
                    </SettingsListV2>
                  </div>
                </Show>
                <Show when={activeSection() === "connection"}>
                  <div class="settings-v2-section">
                    <div class="settings-v2-oxp-attachments-heading">
                      <div>
                        <h3 class="settings-v2-section-title">{language.t("settings.oxp.attachments.title")}</h3>
                        <p>{language.t("settings.oxp.attachments.description")}</p>
                      </div>
                      <div class="settings-v2-oxp-attachments-actions">
                        <ButtonV2
                          size="small"
                          variant="outline"
                          disabled={!!store.busy}
                          onClick={() => startAttachment("openai")}
                        >
                          {language.t("settings.oxp.attachments.addOpenai")}
                        </ButtonV2>
                        <ButtonV2
                          size="small"
                          variant="outline"
                          disabled={!!store.busy}
                          onClick={() => startAttachment("cloudflare")}
                        >
                          {language.t("settings.oxp.attachments.addCloudflare")}
                        </ButtonV2>
                      </div>
                    </div>
                    <SettingsListV2>
                      <Show when={store.attachmentDraft}>
                        {(draft) => {
                          const value = draft()
                          const key = `draft:${value.id ?? value.kind}`
                          const existing = value.id
                            ? current().attachments.find((attachment) => attachment.id === value.id)
                            : undefined
                          const canSave = canSaveOxpAttachmentDraft(
                            value.kind,
                            value,
                            store.attachmentTokenEntered,
                            existing?.credentialPresent === true,
                          )
                          return (
                            <div class="settings-v2-oxp-attachment-editor">
                              <div class="settings-v2-oxp-attachment-editor-wide settings-v2-oxp-attachment-title">
                                <span dir="auto">
                                  {value.id
                                    ? language.t("settings.oxp.attachments.edit")
                                    : language.t(
                                        `settings.oxp.attachments.add${value.kind === "openai" ? "Openai" : "Cloudflare"}`,
                                      )}
                                </span>
                                <Tag>{language.t(`settings.oxp.attachments.kind.${value.kind}`)}</Tag>
                              </div>
                              <label class="settings-v2-oxp-attachment-field">
                                <span dir="auto">{language.t("settings.oxp.attachments.label")}</span>
                                <TextInputV2
                                  dir="auto"
                                  type="text"
                                  appearance="base"
                                  value={value.label}
                                  onInput={(event) => updateAttachmentDraft({ label: event.currentTarget.value })}
                                  onKeyDown={(event) => {
                                    if (event.key === "Enter") saveAttachmentDraft()
                                    if (event.key === "Escape") cancelAttachment()
                                  }}
                                  placeholder={language.t("settings.oxp.attachments.labelPlaceholder")}
                                  spellcheck={false}
                                  autocorrect="off"
                                  autocomplete="off"
                                  aria-label={language.t("settings.oxp.attachments.label")}
                                />
                              </label>
                              <label class="settings-v2-oxp-attachment-field">
                                <span dir="auto">
                                  {value.kind === "openai"
                                    ? language.t("settings.oxp.tunnel.id.title")
                                    : language.t("settings.oxp.cloudflare.hostname.title")}
                                </span>
                                <TextInputV2
                                  dir="ltr"
                                  type="text"
                                  appearance="base"
                                  value={value.kind === "openai" ? value.tunnelID : value.hostname}
                                  onInput={(event) =>
                                    updateAttachmentDraft(
                                      value.kind === "openai"
                                        ? { tunnelID: event.currentTarget.value }
                                        : { hostname: event.currentTarget.value },
                                    )
                                  }
                                  onKeyDown={(event) => {
                                    if (event.key === "Enter") saveAttachmentDraft()
                                    if (event.key === "Escape") cancelAttachment()
                                  }}
                                  placeholder={
                                    value.kind === "openai"
                                      ? language.t("settings.oxp.tunnel.id.placeholder")
                                      : language.t("settings.oxp.cloudflare.hostnamePlaceholder")
                                  }
                                  spellcheck={false}
                                  autocorrect="off"
                                  autocomplete="off"
                                  autocapitalize="off"
                                  aria-label={
                                    value.kind === "openai"
                                      ? language.t("settings.oxp.tunnel.id.title")
                                      : language.t("settings.oxp.cloudflare.hostname.title")
                                  }
                                />
                              </label>
                              <Show when={value.kind === "cloudflare"}>
                                <label class="settings-v2-oxp-attachment-field settings-v2-oxp-attachment-editor-wide">
                                  <span dir="auto">{language.t("settings.oxp.cloudflare.tokenTitle")}</span>
                                  <TextInputV2
                                    ref={(element) => {
                                      if (element) attachmentTokenInputs.set(key, element)
                                      else attachmentTokenInputs.delete(key)
                                    }}
                                    dir="ltr"
                                    type="password"
                                    appearance="base"
                                    placeholder={
                                      existing?.credentialPresent
                                        ? language.t("settings.oxp.cloudflare.tokenSaved")
                                        : language.t("settings.oxp.cloudflare.tokenPlaceholder")
                                    }
                                    disabled={
                                      !current().secureStorage.available ||
                                      current().secureStorage.credentialState === "unreadable"
                                    }
                                    autocomplete="off"
                                    spellcheck={false}
                                    aria-label={language.t("settings.oxp.cloudflare.tokenTitle")}
                                    onInput={(event) =>
                                      setStore("attachmentTokenEntered", Boolean(event.currentTarget.value.trim()))
                                    }
                                    onKeyDown={(event) => {
                                      if (event.key === "Enter") saveAttachmentDraft()
                                      if (event.key === "Escape") cancelAttachment()
                                    }}
                                  />
                                  <Show
                                    when={value.id && existing?.kind === "cloudflare" && existing.credentialPresent}
                                  >
                                    <button
                                      class="settings-v2-oxp-clear-key"
                                      type="button"
                                      disabled={!!store.busy}
                                      onClick={() => value.id && clearAttachmentSecret(value.id)}
                                    >
                                      {language.t("settings.oxp.cloudflare.clearToken")}
                                    </button>
                                  </Show>
                                </label>
                              </Show>
                              <div class="settings-v2-oxp-attachment-field settings-v2-oxp-attachment-editor-wide settings-v2-oxp-attachment-auto">
                                <span dir="auto">{language.t("settings.oxp.attachments.autoConnect")}</span>
                                <Switch
                                  checked={value.autoConnect}
                                  disabled={!!store.busy}
                                  onChange={(autoConnect) => updateAttachmentDraft({ autoConnect })}
                                  aria-label={language.t("settings.oxp.attachments.autoConnect")}
                                />
                              </div>
                              <div class="settings-v2-oxp-attachment-editor-actions">
                                <ButtonV2
                                  size="small"
                                  variant="outline"
                                  disabled={!!store.busy}
                                  onClick={cancelAttachment}
                                >
                                  {language.t("common.cancel")}
                                </ButtonV2>
                                <ButtonV2
                                  size="small"
                                  variant="contrast"
                                  disabled={!!store.busy || !canSave}
                                  onClick={saveAttachmentDraft}
                                >
                                  {language.t("common.save")}
                                </ButtonV2>
                              </div>
                            </div>
                          )
                        }}
                      </Show>
                      <For each={current().attachments}>
                        {(attachment) => {
                          const identifier = oxpAttachmentIdentifier(attachment)
                          const active = isOxpAttachmentActive(attachment.state)
                          const connectable = isOxpAttachmentConnectable(attachment)
                          const url = verifiedOxpAttachmentUrl(attachment)
                          const connectionBusy =
                            store.attachmentBusyID === attachment.id &&
                            (store.busy === "attachment-connect" || store.busy === "attachment-disconnect")
                          return (
                            <div class="settings-v2-oxp-attachment-row" data-state={attachment.state}>
                              <div class="settings-v2-oxp-attachment-lead">
                                <div class="settings-v2-oxp-attachment-icon" aria-hidden="true">
                                  <Icon name="globe" size="small" />
                                </div>
                                <div class="settings-v2-oxp-attachment-copy">
                                  <div class="settings-v2-oxp-attachment-title">
                                    <span class="settings-v2-oxp-attachment-label" dir="auto">
                                      {attachment.label}
                                    </span>
                                    <Tag>{language.t(`settings.oxp.attachments.kind.${attachment.kind}`)}</Tag>
                                    <Tag>{connectionLabel(language, attachment.state)}</Tag>
                                  </div>
                                  <Show when={identifier}>
                                    <bdi class="settings-v2-oxp-attachment-identifier" dir="ltr">
                                      {identifier}
                                    </bdi>
                                  </Show>
                                  <Show when={attachment.detail}>
                                    {(detail) => (
                                      <span class="settings-v2-oxp-attachment-detail" role="status">
                                        {detail()}
                                      </span>
                                    )}
                                  </Show>
                                </div>
                              </div>
                              <div class="settings-v2-oxp-attachment-meta">
                                <div class="settings-v2-oxp-attachment-auto">
                                  <span dir="auto">{language.t("settings.oxp.attachments.autoConnect")}</span>
                                  <Switch
                                    checked={attachment.autoConnect}
                                    disabled={!!store.busy}
                                    onChange={(autoConnect) => setAttachmentAutoConnect(attachment, autoConnect)}
                                    aria-label={language.t("settings.oxp.attachments.autoConnect")}
                                  />
                                </div>
                                <div class="settings-v2-oxp-attachment-controls">
                                  <ButtonV2
                                    size="small"
                                    variant={active ? "outline" : "contrast"}
                                    disabled={!!store.busy || (!active && (!current().enabled || !connectable))}
                                    onClick={() => toggleAttachmentConnection(attachment)}
                                  >
                                    {connectionBusy
                                      ? language.t("settings.oxp.connection.working")
                                      : active
                                        ? language.t("settings.oxp.connection.disconnect")
                                        : language.t("settings.oxp.connection.connect")}
                                  </ButtonV2>
                                  <IconButtonV2
                                    type="button"
                                    size="small"
                                    variant="ghost-muted"
                                    icon={<Icon name="edit" size="small" />}
                                    aria-label={language.t("settings.oxp.attachments.edit")}
                                    title={language.t("settings.oxp.attachments.edit")}
                                    disabled={!!store.busy}
                                    onClick={() => editAttachment(attachment)}
                                  />
                                  <IconButtonV2
                                    type="button"
                                    size="small"
                                    variant="ghost-muted"
                                    icon={<Icon name="trash" size="small" class="!text-v2-state-fg-danger" />}
                                    aria-label={language.t("settings.oxp.attachments.delete")}
                                    title={language.t("settings.oxp.attachments.delete")}
                                    disabled={!!store.busy}
                                    onClick={() => deleteAttachment(attachment)}
                                  />
                                </div>
                              </div>
                              <Show when={url}>
                                {(verifiedUrl) => (
                                  <div class="settings-v2-oxp-attachment-url">
                                    <bdi dir="ltr">
                                      <code title={verifiedUrl()}>{verifiedUrl()}</code>
                                    </bdi>
                                    <ButtonV2
                                      size="small"
                                      variant="outline"
                                      disabled={!!store.busy}
                                      onClick={() => copyAttachmentUrl(verifiedUrl())}
                                    >
                                      {language.t("settings.oxp.attachments.copyUrl")}
                                    </ButtonV2>
                                  </div>
                                )}
                              </Show>
                            </div>
                          )
                        }}
                      </For>
                      <Show when={current().attachments.length === 0 && !store.attachmentDraft}>
                        <div class="settings-v2-oxp-empty">
                          <Icon name="globe" />
                          <strong>{language.t("settings.oxp.attachments.empty")}</strong>
                          <span>{language.t("settings.oxp.attachments.emptyDescription")}</span>
                        </div>
                      </Show>
                    </SettingsListV2>
                    <SettingsListV2>
                      <SettingsRowV2
                        title={language.t("settings.oxp.openai.apiKey.title")}
                        description={
                          !current().secureStorage.available
                            ? (current().secureStorage.detail ?? language.t("settings.oxp.openai.apiKey.unavailable"))
                            : current().secureStorage.credentialState === "unreadable"
                              ? language.t("settings.oxp.openai.apiKey.unreadable")
                              : language.t("settings.oxp.openai.apiKey.description")
                        }
                      >
                        <div class="settings-v2-oxp-key-control">
                          <div class="settings-v2-oxp-field-actions">
                            <TextInputV2
                              ref={apiKeyInput}
                              type="password"
                              appearance="base"
                              placeholder={
                                current().openai.apiKeyPresent
                                  ? language.t("settings.oxp.openai.apiKey.replacePlaceholder")
                                  : language.t("settings.oxp.openai.apiKey.placeholder")
                              }
                              disabled={!current().secureStorage.available}
                              autocomplete="off"
                              spellcheck={false}
                              aria-label={language.t("settings.oxp.openai.apiKey.title")}
                              onKeyDown={(event) => event.key === "Enter" && saveApiKey()}
                            />
                            <ButtonV2
                              size="small"
                              variant="outline"
                              disabled={
                                !!store.busy ||
                                !current().secureStorage.available ||
                                current().secureStorage.credentialState === "unreadable"
                              }
                              onClick={saveApiKey}
                            >
                              {language.t("common.save")}
                            </ButtonV2>
                          </div>
                          <Show
                            when={
                              current().secureStorage.available &&
                              current().secureStorage.credentialState === "unreadable"
                            }
                          >
                            <button
                              class="settings-v2-oxp-clear-key"
                              type="button"
                              disabled={!!store.busy}
                              onClick={resetUnreadableCredentialStore}
                            >
                              {language.t("settings.oxp.openai.apiKey.reset")}
                            </button>
                          </Show>
                          <Show when={current().openai.apiKeyPresent}>
                            <button
                              class="settings-v2-oxp-clear-key"
                              type="button"
                              disabled={!!store.busy}
                              onClick={() => api && void run("openai-key", () => api.clearOpenAiApiKey())}
                            >
                              {language.t("settings.oxp.openai.apiKey.clear")}
                            </button>
                          </Show>
                        </div>
                      </SettingsRowV2>
                    </SettingsListV2>
                  </div>
                </Show>
                <Show when={activeSection() === "background"}>
                  <div class="settings-v2-section">
                    <div class="settings-v2-oxp-section-heading">
                      <div>
                        <h3 class="settings-v2-section-title">{language.t("settings.oxp.lifecycle.title")}</h3>
                        <p>{language.t("settings.oxp.lifecycle.description")}</p>
                      </div>
                    </div>
                    <SettingsListV2>
                      <For each={lifecycleRows}>
                        {([key, title, description]) => (
                          <SettingsRowV2 title={language.t(title)} description={language.t(description)}>
                            <Switch
                              checked={current().lifecycle[key]}
                              disabled={!!store.busy}
                              onChange={(value) => setLifecycle(key, value)}
                            />
                          </SettingsRowV2>
                        )}
                      </For>
                    </SettingsListV2>
                  </div>
                </Show>
                <Show when={activeSection() === "activity"}>
                  <div class="settings-v2-section">
                    <div class="settings-v2-oxp-section-heading">
                      <div>
                        <h3 class="settings-v2-section-title">{language.t("settings.oxp.activity.title")}</h3>
                        <p>{language.t("settings.oxp.activity.description")}</p>
                      </div>
                      <Show when={api?.exportDiagnostics}>
                        <ButtonV2
                          size="small"
                          variant="outline"
                          icon="download"
                          disabled={!!store.busy}
                          onClick={() => {
                            const exportDiagnostics = api?.exportDiagnostics
                            if (!exportDiagnostics) return
                            setStore("busy", "diagnostics")
                            void exportDiagnostics()
                              .then(() =>
                                showToast({
                                  variant: "success",
                                  icon: "check",
                                  title: language.t("settings.oxp.activity.exported"),
                                }),
                              )
                              .catch(() =>
                                showToast({
                                  variant: "error",
                                  title: language.t("settings.oxp.actionFailed"),
                                }),
                              )
                              .finally(() => !disposed && setStore("busy", undefined))
                          }}
                        >
                          {language.t("settings.oxp.activity.export")}
                        </ButtonV2>
                      </Show>
                    </div>
                    <div class="settings-v2-oxp-diagnostics">
                      <div>
                        <span>{language.t("settings.oxp.activity.handshake")}</span>
                        <strong>{formatWhen(language, current().tunnel.lastHandshakeAt)}</strong>
                      </div>
                      <div>
                        <span>{language.t("settings.oxp.activity.lastRequest")}</span>
                        <strong>{formatWhen(language, current().metrics.lastRequestAt)}</strong>
                      </div>
                      <div>
                        <span>{language.t("settings.oxp.activity.lastOperation")}</span>
                        <strong>{formatWhen(language, current().metrics.lastOperationAt)}</strong>
                      </div>
                      <div>
                        <span>{language.t("settings.oxp.activity.failures")}</span>
                        <strong>{current().metrics.failures.toLocaleString()}</strong>
                      </div>
                    </div>
                  </div>
                </Show>
              </>
            )}
          </Show>
        </Show>
      </div>
    </>
  )
}
