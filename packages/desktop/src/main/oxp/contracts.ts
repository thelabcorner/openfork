import type { SidecarOxpGrant, SidecarOxpWorkerPolicy } from "../sidecar-protocol"
import type { OxpLifecycle } from "./config"
import type { OxpAttachmentSaveInput, OxpAttachmentView, OxpConnectionState } from "./attachments"

export type {
  OxpAttachmentConfig,
  OxpAttachmentCreate,
  OxpAttachmentSaveInput,
  OxpAttachmentUpdate,
  OxpAttachmentView,
  OxpCloudflareAttachmentConfig,
  OxpCloudflareAttachmentView,
  OxpConnectionState,
  OxpOpenAIAttachmentConfig,
  OxpOpenAIAttachmentView,
} from "./attachments"

export type OxpDesktopGrant = Omit<SidecarOxpGrant, "code"> & { code: boolean }

export type OxpDesktopState = {
  version: 2
  /** Monotonic Electron-main projection revision used to reject stale async UI responses. */
  stateRevision: number
  enabled: boolean
  connector: { id: string; label: string }
  configRevision: number
  roots: Array<{ id: string; alias: string; path: string; available: boolean; managedByProject: boolean }>
  grant: OxpDesktopGrant
  workerPolicy: SidecarOxpWorkerPolicy
  attachments: OxpAttachmentView[]
  endpoint: {
    state: "stopped" | "starting" | "ready" | "error"
    generation?: number
    schemaFingerprint?: string
  }
  tunnel: {
    state: OxpConnectionState
    tunnelID: string
    lastHandshakeAt?: number
    detail?: string
  }
  cloudflare: {
    state: OxpConnectionState
    hostname: string
    autoConnect: boolean
    endpointUrl?: string
    tunnelTokenPresent: boolean
    detail?: string
  }
  openai: {
    apiKeyPresent: boolean
  }
  secureStorage: {
    available: boolean
    credentialState: "ready" | "unreadable"
    detail?: string
  }
  lifecycle: OxpLifecycle
  migration: {
    imported: boolean
    retired: boolean
    canRetire: boolean
    importedAt?: number
    retiredAt?: number
  }
  metrics: {
    lastRequestAt?: number
    lastOperationAt?: number
    calls: number
    failures: number
    augmentationCalls: number
    supervisionCalls: number
    delegationCalls: number
    parentEpochs: number
    parentEpochReminders: number
    unattributedParentCalls: number
    trackedParents: number
  }
}

export type OxpStateListener = (state: OxpDesktopState) => void

export const EMPTY_GRANT: OxpDesktopGrant = Object.freeze({
  read: false,
  write: false,
  process: false,
  code: false,
  ofxpManagement: false,
  git: false,
  integrations: false,
  browser: false,
  filesReceive: false,
  filesSend: false,
  automation: false,
  sessionSupervision: "none",
  requestSupervision: false,
  delegation: "disabled",
  nestedDelegation: false,
})

export const EMPTY_METRICS: OxpDesktopState["metrics"] = Object.freeze({
  calls: 0,
  failures: 0,
  augmentationCalls: 0,
  supervisionCalls: 0,
  delegationCalls: 0,
  parentEpochs: 0,
  parentEpochReminders: 0,
  unattributedParentCalls: 0,
  trackedParents: 0,
})
