export * as OfxpCapability from "./capability"

import { createHash } from "node:crypto"
import { Context, Effect, Layer, Schema } from "effect"
import { HttpClient } from "effect/unstable/http"
import { Database } from "@opencode-ai/core/database/database"
import { SessionInspection } from "@opencode-ai/core/session/inspection"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { BrowserHostBroker } from "@opencode-ai/core/browser/host-broker"
import { httpClient } from "@opencode-ai/core/effect/app-node-platform"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { OfxpInvocation } from "@opencode-ai/core/ofxp-invocation"
import { OfxpPeer } from "@opencode-ai/core/ofxp-peer"
import { AppProcess } from "@opencode-ai/core/process"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { Ofxp } from "@opencode-ai/schema/ofxp"
import { ExchangeError } from "@/exchange/error"
import { ExternalCode } from "@/exchange/code"
import { ExchangeRequestDigest } from "@/exchange/request-digest"
import { ExchangeFind } from "@/exchange/find"
import { ExchangeGrounding } from "@/exchange/grounding"
import { ExchangeProject } from "@/exchange/project"
import { ExchangeRead } from "@/exchange/read"
import { ExchangeWrite } from "@/exchange/write"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Symbols } from "@/symbols/service"
import { BrokerContract } from "@/tool/broker-contract"
import { OfxpSkillCapability } from "./augmentation/skill"
import { OfxpSymbolsCapability } from "./augmentation/symbols"
import { OfxpWebCapability } from "./augmentation/web"
import { OfxpLspCapability } from "./augmentation/lsp"
import { OfxpGitCapability } from "./augmentation/git"
import { OfxpBrowserCapability } from "./augmentation/browser"
import { OfxpProcessCapability } from "./augmentation/process"
import { OfxpEditCapability } from "./augmentation/edit"
import { OfxpPatchCapability } from "./augmentation/patch"
import { OfxpSympyCapability } from "./augmentation/sympy"
import { OfxpTypecheckCapability } from "./augmentation/typecheck"
import { OfxpTestCapability } from "./augmentation/test"
import { OfxpArchiveCapability } from "./augmentation/archive"
import * as OfxpDownloadCapability from "./augmentation/download"
import * as OfxpPdfCapability from "./augmentation/pdf"
import { OfxpJsonCapability } from "./augmentation/json"
import { OfxpSqliteCapability } from "./augmentation/sqlite"
import { OfxpDockerCapability } from "./augmentation/docker"
import { DockerProcess } from "@/docker/process"
import { DockerTyped } from "@/docker/typed"
import { OfxpMemoryCapability } from "./augmentation/memory"
import { OfxpRefactorCapability } from "./augmentation/refactor"
import { OfxpAttribution } from "./attribution"
import { OfxpRoot } from "./root"
import { OfxpPrincipal } from "./principal"
import { OfxpSessionSearch } from "./supervision/session-search"
import { OfxpSessionSupervision } from "./supervision/session"
import { OfxpRequestSupervision } from "./supervision/request"
import { OfxpSessionControl } from "./supervision/session-control"
import { OxpSessionControl } from "@/oxp/session-control"
import { OxpSessionControlV1 } from "@/oxp/session-control-v1"
import type { PeerCertificateIdentity } from "./certificate"

const ReadArgs = Schema.Struct({
  path: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  action: Schema.optional(Schema.Literals(["read", "tail"])),
  offset: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  limit: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  columnOffset: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))).annotate({ description: "1-based UTF-16 column from the returned continuation; use with offset." }),
  expectedFingerprint: Schema.optional(Schema.String.check(Schema.isMaxLength(128))),
})
type ReadArgs = typeof ReadArgs.Type

const FindArgs = Schema.Struct({
  path: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  glob: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  grep: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  include: Schema.optional(Schema.String.check(Schema.isMaxLength(1024))),
})

const ProjectArgs = Schema.Struct({
  path: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  action: Schema.optional(Schema.Literals(["summary", "structure", "recent"])),
  depth: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(32))),
  maxEntries: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(100_000))),
  recent: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(10_000))),
})

const WriteArgs = Schema.Struct({
  path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  content: Schema.String.check(Schema.isMaxLength(512 * 1024)),
  expectedFingerprint: Schema.optional(Schema.String.check(Schema.isMaxLength(128))),
})
const MAX_RESULT_OUTPUT_CHARS = 128 * 1024

const SessionSearchArgs = Schema.Struct({
  query: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  tool: Schema.optional(Schema.String.check(Schema.isMaxLength(128))),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))),
  ranking: Schema.optional(Schema.Literals(["recent", "relevance"])),
})
const SessionListArgs = Schema.Struct({
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 }))),
  search: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  includeArchived: Schema.optional(Schema.Boolean),
  rootsOnly: Schema.optional(Schema.Boolean),
  cursor: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512))),
})
const SessionTargetArgs = Schema.Struct({ sessionID: SessionSchema.ID })
const SessionRecallArgs = Schema.Struct({
  sessionID: SessionSchema.ID,
  mode: Schema.optional(Schema.Literals(["search", "precompaction", "recent"])),
  search: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  tool: Schema.optional(Schema.String.check(Schema.isMaxLength(128))),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
  cursor: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512))),
  checkpointMessageID: Schema.optional(SessionSchema.ID),
})
const SessionReadArgs = Schema.Struct({
  sessionID: SessionSchema.ID,
  messageID: SessionSchema.ID,
  partID: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
  cursor: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512))),
  maxBytes: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32 * 1024 }))),
})
const SessionPromptArgs = Schema.Struct({
  sessionID: SessionSchema.ID,
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64 * 1024)),
})
const SessionSelectionArgs = Schema.Struct({
  sessionID: SessionSchema.ID,
  model: Schema.Struct({
    providerID: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
    modelID: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
    accountID: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
    variant: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
  }),
})
const SessionTodoSetArgs = Schema.Struct({
  sessionID: SessionSchema.ID,
  todos: Schema.Array(Schema.Struct({
    content: Schema.String.check(Schema.isMaxLength(2048)),
    status: Schema.String.check(Schema.isMaxLength(64)),
    priority: Schema.String.check(Schema.isMaxLength(64)),
  })).check(Schema.isMaxLength(200)),
})
const SessionCheckpointArgs = Schema.Struct({
  sessionID: SessionSchema.ID,
  mode: Schema.optional(Schema.Literals(["help", "list", "search", "view", "diff"])),
  query: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  touchedPath: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  status: Schema.optional(Schema.Literals(["capturing", "ready", "partial", "aborted", "error"])),
  kind: Schema.optional(Schema.Literals(["turn", "manual", "pre-revert", "baseline"])),
  ordinal: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000_000 }))),
  checkpointID: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
  scope: Schema.optional(Schema.Literals(["turn", "session"])),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  maxBytes: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 2_000, maximum: 80_000 }))),
})
const SessionChildrenArgs = Schema.Struct({
  sessionID: SessionSchema.ID,
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 }))),
  order: Schema.optional(Schema.Literals(["recent", "created"])).annotate({ description: "recent (default) for active supervision; created is stable for full cohort traversal" }),
  cursor: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512))).annotate({ description: "Opaque nextCursor from a previous children page for the same parent, peer grant, order and limit" }),
})
const SessionMessagesArgs = Schema.Struct({
  sessionID: SessionSchema.ID,
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))),
  beforeMessageID: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
})
const RequestTargetArgs = Schema.Struct({
  sessionID: SessionSchema.ID,
})
const RequestReplyArgs = Schema.Struct({
  sessionID: SessionSchema.ID,
  requestID: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  reply: Schema.Literals(["once", "always", "reject"]),
  message: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
})
const RequestQuestionAnswerArgs = Schema.Struct({
  sessionID: SessionSchema.ID,
  requestID: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  answers: Schema.Array(Schema.Array(Schema.String.check(Schema.isMaxLength(4096))).check(Schema.isMaxLength(32))).check(Schema.isMaxLength(32)),
  details: Schema.optional(Schema.Array(Schema.String.check(Schema.isMaxLength(4096))).check(Schema.isMaxLength(32))),
})
const RequestQuestionRejectArgs = Schema.Struct({
  sessionID: SessionSchema.ID,
  requestID: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
})

type Definition = {
  readonly id: Ofxp.CapabilityID
  readonly description: string
  readonly schema?: Schema.Top
  readonly inputSchema?: unknown
  readonly authority: Ofxp.CapabilityClass
  readonly plane?: Ofxp.Plane
  readonly mutation: Ofxp.MutationClass
  readonly commitClass: Ofxp.CommitClass
  readonly requiresRoot: boolean
  /** Operation-dependent capabilities are discoverable with any listed grant. */
  readonly discoverAuthorities?: readonly Ofxp.CapabilityClass[]
  /** Capabilities with a conjunctive authority requirement may opt into all-grants discovery. */
  readonly discoverAllAuthorities?: boolean
}

const DEFINITIONS = Object.freeze([
  Object.freeze({
    id: "request.list" as const,
    description: "List bounded pending Permission and Question requests for one existing Session under one approved root.",
    schema: RequestTargetArgs,
    authority: "requestSupervision",
    plane: "supervision",
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "request.permission.reply" as const,
    description: "Settle one pending Permission request belonging to the addressed Session and approved root.",
    schema: RequestReplyArgs,
    authority: "requestSupervision",
    plane: "supervision",
    mutation: "non-idempotent",
    commitClass: "non_idempotent_mutation",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "request.question.answer" as const,
    description: "Answer one pending Question request belonging to the addressed Session and approved root.",
    schema: RequestQuestionAnswerArgs,
    authority: "requestSupervision",
    plane: "supervision",
    mutation: "non-idempotent",
    commitClass: "non_idempotent_mutation",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "request.question.reject" as const,
    description: "Reject one pending Question request belonging to the addressed Session and approved root.",
    schema: RequestQuestionRejectArgs,
    authority: "requestSupervision",
    plane: "supervision",
    mutation: "non-idempotent",
    commitClass: "non_idempotent_mutation",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "session.list" as const,
    description: "List bounded durable Sessions visible under the peer's approved Session-supervision roots.",
    schema: SessionListArgs,
    authority: "sessionSupervision",
    plane: "supervision",
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: false,
  }),
  Object.freeze({
    id: "session.get" as const,
    description: "Inspect one existing remote Session after resolving its durable directory under an approved Session-supervision root.",
    schema: SessionTargetArgs,
    authority: "sessionSupervision",
    plane: "supervision",
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: false,
  }),
  Object.freeze({
    id: "session.selection" as const,
    description: "Read the selected agent and model for one existing remote Session under an approved root.",
    schema: SessionTargetArgs,
    authority: "sessionSupervision",
    plane: "supervision",
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: false,
  }),
  Object.freeze({
    id: "session.messages" as const,
    description: "Read a bounded page of messages from one existing Session under an approved Session-supervision root.",
    schema: SessionMessagesArgs,
    authority: "sessionSupervision",
    plane: "supervision",
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: false,
  }),
  Object.freeze({
    id: "session.children" as const,
    description: "Page through child Sessions under approved supervision roots. Use order=created and nextCursor for stable exhaustive retrieval across worker updates. Cursors are scoped to peer grant, parent and order; expiry requires a fresh first page.",
    schema: SessionChildrenArgs,
    authority: "sessionSupervision",
    plane: "supervision",
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: false,
  }),
  Object.freeze({
    id: "session.context" as const,
    description: "Inspect the compaction-aware context snapshot of one existing remote Session: admitted checkpoint, reconstructed effective tail, and session-scoped usage fields.",
    schema: SessionTargetArgs,
    authority: "sessionSupervision",
    plane: "supervision",
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: false,
  }),
  Object.freeze({
    id: "session.recall" as const,
    description: "Recover bounded evidence from one existing remote Session with source locators, fidelity labels and deterministic cursors.",
    schema: SessionRecallArgs,
    authority: "sessionSupervision",
    plane: "supervision",
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: false,
  }),
  Object.freeze({
    id: "session.read" as const,
    description: "Read original persisted source text for one exact message/part of a supervised remote Session with explicit fidelity labels.",
    schema: SessionReadArgs,
    authority: "sessionSupervision",
    plane: "supervision",
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: false,
  }),
  Object.freeze({
    id: "session.search" as const,
    description: "Search bounded historical Session evidence inside one or more approved remote roots. Requires the separate Session-supervision grant.",
    schema: SessionSearchArgs,
    authority: "sessionSupervision",
    plane: "supervision",
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: false,
  }),
  ...(["pause", "resume", "abort", "archive", "unarchive"] as const).map((action) => Object.freeze({
    id: `session.${action}` as Ofxp.CapabilityID,
    description: `Apply native ${action} control to one existing remote Session under an approved root.`,
    schema: SessionTargetArgs,
    authority: "sessionSupervision" as const,
    plane: "supervision" as const,
    mutation: "non-idempotent" as const,
    commitClass: "non_idempotent_mutation" as const,
    requiresRoot: true,
  })),
  ...(["steer", "send", "turn"] as const).map((action) => Object.freeze({
    id: `session.${action}` as Ofxp.CapabilityID,
    description: `Send ${action === "steer" ? "safe-boundary guidance" : "a prompt"} to one existing remote Session under an approved root.`,
    schema: SessionPromptArgs,
    authority: "sessionControl" as const,
    plane: "supervision" as const,
    mutation: "non-idempotent" as const,
    commitClass: "non_idempotent_mutation" as const,
    requiresRoot: true,
  })),
  Object.freeze({
    id: "session.select" as const,
    description: "Change the model selection for one existing remote Session under an approved root.",
    schema: SessionSelectionArgs,
    authority: "sessionControl",
    plane: "supervision",
    mutation: "non-idempotent",
    commitClass: "non_idempotent_mutation",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "session.delete" as const,
    description: "Delete one existing remote Session and its complete descendant tree after every descendant is verified beneath the same approved root.",
    schema: SessionTargetArgs,
    authority: "sessionControl",
    plane: "supervision",
    mutation: "non-idempotent",
    commitClass: "non_idempotent_mutation",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "session.background_subagents" as const,
    description: "Promote already-running subagent jobs for one existing remote Session to durable background work.",
    schema: SessionTargetArgs,
    authority: "sessionControl",
    plane: "supervision",
    mutation: "non-idempotent",
    commitClass: "non_idempotent_mutation",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "session.todo.get" as const,
    description: "Read the bounded todo list owned by one existing remote Session under an approved root.",
    schema: SessionTargetArgs,
    authority: "sessionSupervision",
    plane: "supervision",
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "session.todo.set" as const,
    description: "Replace the bounded todo list owned by one existing remote Session under an approved root.",
    schema: SessionTodoSetArgs,
    authority: "sessionControl",
    plane: "supervision",
    mutation: "non-idempotent",
    commitClass: "non_idempotent_mutation",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "session.checkpoint" as const,
    description: "Read bounded checkpoint history or inspect a checkpoint belonging to one existing remote Session under an approved root; restore is not exposed.",
    schema: SessionCheckpointArgs,
    authority: "sessionSupervision",
    plane: "supervision",
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "session.goal.status" as const,
    description: "Read the focused Goal owned by one existing remote Session under an approved root.",
    schema: SessionTargetArgs,
    authority: "sessionSupervision",
    plane: "supervision",
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "read" as const,
    description: "Read or tail a file or directory inside one approved remote root. Copy a clipped line's continuation into read before advancing.",
    schema: ReadArgs,
    authority: "read",
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "find" as const,
    description: "Glob filenames or grep text inside one approved remote root.",
    schema: FindArgs,
    authority: "read",
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "project" as const,
    description: "Inspect bounded project metadata, structure, or recent files inside one approved remote root.",
    schema: ProjectArgs,
    authority: "read",
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "write" as const,
    description: "Atomically replace one text file inside an approved remote root with receipt-backed idempotency.",
    schema: WriteArgs,
    authority: "write",
    mutation: "idempotent",
    commitClass: "idempotent_mutation",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "edit" as const,
    description: "Apply stale-safe precision edits to one text file inside an approved remote root using the shared OpenFork edit engine.",
    schema: OfxpEditCapability.Parameters,
    authority: "write",
    mutation: "non-idempotent",
    commitClass: "non_idempotent_mutation",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "patch" as const,
    description: "Plan or apply a guarded multi-file patch inside one approved remote root using the shared OpenFork patch engine. Independent file operations may be accepted, already satisfied, or reported as conflicts; structured resolution metadata supports targeted retry and moves remain indivisible.",
    schema: OfxpPatchCapability.Parameters,
    authority: "write",
    mutation: "non-idempotent",
    commitClass: "non_idempotent_mutation",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "web" as const,
    description: "Fetch known URLs, search the web, or inspect available web-search providers through the remote host.",
    schema: OfxpWebCapability.Parameters,
    authority: "integrations",
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: false,
  }),
  Object.freeze({
    id: "skill" as const,
    description: "Discover, search, or load project-local skills strictly inside one approved remote root.",
    schema: OfxpSkillCapability.Parameters,
    authority: "read",
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "archive" as const,
    description: "Inspect archives with read authority; create/extract additionally require write authority, and system-backed inspection additionally requires process authority.",
    schema: OfxpArchiveCapability.Parameters,
    authority: "read",
    mutation: "non-idempotent",
    commitClass: "non_idempotent_mutation",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "download" as const,
    description: "Stream an HTTP(S) file into an approved remote root, with independent integrations/write grants, SHA-256 verification and durable invocation receipts.",
    schema: OfxpDownloadCapability.Parameters,
    authority: "write",
    discoverAuthorities: ["write", "integrations"] as const,
    mutation: "non-idempotent",
    commitClass: "non_idempotent_mutation",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "pdf" as const,
    description: "Read-only PDF inspect/bookmarks/search/text and visual render of one remote page. Image pixels travel in a bounded inline media result, not text; requires a vision-capable recipient and read grant. No OCR, editing, conversion or PDF writes.",
    schema: OfxpPdfCapability.Parameters,
    authority: "read",
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "json" as const,
    description: "Analyze bounded JSON-family data inline or inside an approved root; durable format/patch commits require write authority and stale-safe receipt semantics.",
    schema: OfxpJsonCapability.Parameters,
    authority: "read",
    discoverAuthorities: ["read", "write"] as const,
    mutation: "non-idempotent",
    commitClass: "non_idempotent_mutation",
    requiresRoot: false,
  }),
  Object.freeze({
    id: "docker" as const,
    description: "Inspect scoped Compose projects, containers, service health, ports, dependencies and bounded logs; preview single-container lifecycle operations. Requires an approved root plus read and process grants; no lifecycle execution or arbitrary commands.",
    schema: OfxpDockerCapability.Parameters,
    authority: "read",
    discoverAuthorities: ["read", "process"] as const,
    discoverAllAuthorities: true,
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "sqlite" as const,
    description: "Inspect/query approved-root SQLite databases with read authority; transactional run and export use write authority with path-specific commit revalidation and receipt-backed non-replay.",
    schema: OfxpSqliteCapability.Parameters,
    authority: "read",
    discoverAuthorities: ["read", "write"] as const,
    mutation: "non-idempotent",
    commitClass: "non_idempotent_mutation",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "memory" as const,
    description: "Read project/workspace durable memory inside an approved root; remember/forget require write authority and receipt-backed non-replay.",
    schema: OfxpMemoryCapability.Parameters,
    authority: "read",
    discoverAuthorities: ["read", "write"] as const,
    mutation: "non-idempotent",
    commitClass: "non_idempotent_mutation",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "refactor" as const,
    description: "Resolve and plan structured TypeScript refactors with read authority; preview/source mutations require write authority, and confirmed apply typechecks use OFXP-owned process authority.",
    schema: OfxpRefactorCapability.Parameters,
    authority: "read",
    discoverAuthorities: ["read", "write", "process"] as const,
    mutation: "non-idempotent",
    commitClass: "non_idempotent_mutation",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "symbols" as const,
    description: "Search definitions, outline source files, and find usages inside one approved remote root.",
    schema: OfxpSymbolsCapability.Parameters,
    authority: "read",
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "lsp" as const,
    description: "Run language-server inspection for one file inside an approved remote root.",
    schema: OfxpLspCapability.Parameters,
    authority: "read",
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "git" as const,
    description: "Run typed Git inspection and guarded repository mutations inside an approved remote Git worktree.",
    schema: OfxpGitCapability.Parameters,
    authority: "git",
    mutation: "non-idempotent",
    commitClass: "non_idempotent_mutation",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "browser" as const,
    description: "Control the remote OpenFork Desktop browser under an isolated peer/session principal; SnapEye operations add explicit project-root scope.",
    schema: OfxpBrowserCapability.Parameters,
    authority: "browser",
    mutation: "non-idempotent",
    commitClass: "non_idempotent_mutation",
    requiresRoot: false,
  }),
  Object.freeze({
    id: "process" as const,
    description: "Start and control bounded remote process trees inside one approved root with peer/session-scoped handles and receipt-backed mutation reconciliation.",
    schema: OfxpProcessCapability.Parameters,
    authority: "process",
    mutation: "non-idempotent",
    commitClass: "durable_start",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "sympy" as const,
    description: "Run bounded symbolic computation through the remote host's shared process-owned SymPy engine.",
    schema: OfxpSympyCapability.Parameters,
    authority: "process",
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "typecheck" as const,
    description: "Explain TypeScript diagnostics with read authority, or run bounded scoped/full compiler checks with process authority inside an approved root.",
    schema: OfxpTypecheckCapability.Parameters,
    authority: "process",
    discoverAuthorities: ["read", "process"] as const,
    mutation: "none",
    commitClass: "safe_read",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "test" as const,
    description: "List test files with read authority or execute bounded project tests with process authority and receipt-backed non-replay semantics.",
    schema: OfxpTestCapability.Parameters,
    authority: "process",
    discoverAuthorities: ["read", "process"] as const,
    mutation: "non-idempotent",
    commitClass: "non_idempotent_mutation",
    requiresRoot: true,
  }),
  Object.freeze({
    id: "code" as const,
    description:
      "Run stateless confined JavaScript/TypeScript orchestration over granted OFXP capabilities. Every generated leaf call keeps its own peer/root authority and receipt semantics.",
    schema: ExternalCode.Parameters,
    authority: "code",
    mutation: "non-idempotent",
    commitClass: "non_idempotent_mutation",
    requiresRoot: false,
  }),
] satisfies readonly Definition[])

/**
 * The executable augmentation catalog, derived from the actual dispatcher
 * definitions rather than the native-tool parity ledger. Coverage tests compare
 * this runtime truth against the semantic mapping so a mapping name alone can
 * never masquerade as implemented OFXP support.
 */
export const EXECUTABLE_CAPABILITY_IDS: readonly Ofxp.CapabilityID[] = Object.freeze(
  DEFINITIONS.map((item) => item.id),
)

function catalogRow(item: Definition): Ofxp.CapabilityCatalogRow {
  return {
    id: item.id,
    description: item.description,
    authority: item.authority,
    workspaceTier: 3,
    mutation: item.mutation,
    commitClass: item.commitClass,
    requiresRoot: item.requiresRoot,
  }
}

function planeOf(item: Definition): Ofxp.Plane {
  return item.plane ?? "augmentation"
}

function granted(grant: Ofxp.Grant, authority: Ofxp.CapabilityClass) {
  switch (authority) {
    case "read":
    case "write":
    case "git":
    case "process":
    case "code":
    case "integrations":
    case "browser":
    case "filesReceive":
    case "filesSend":
    case "automation":
    case "messaging":
    case "nestedDelegation":
      return grant[authority] ?? false
    case "requestSupervision":
      return grant.requestSupervision && grant.sessionSupervision === "approved-roots"
    case "sessionSupervision":
      return grant.sessionSupervision === "approved-roots"
    case "sessionControl":
      return grant.sessionControl
    case "delegation":
      return grant.delegation === "spawn"
  }
}

function discoverable(grant: Ofxp.Grant, item: Definition) {
  const authorities = item.discoverAuthorities ?? [item.authority]
  return item.discoverAllAuthorities
    ? authorities.every((authority) => granted(grant, authority))
    : authorities.some((authority) => granted(grant, authority))
}

function digestParts(parts: readonly string[]) {
  const hash = createHash("sha256")
  for (const part of parts) {
    const bytes = Buffer.byteLength(part, "utf8")
    hash.update(String(bytes), "ascii").update(":", "ascii").update(part, "utf8")
  }
  return `sha256:${hash.digest("hex")}`
}

function fileDigest(bytes: Uint8Array) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`
}

function descriptorOf(
  item: Definition,
  descriptors: Map<Ofxp.CapabilityID, Ofxp.CapabilityDescriptor>,
): Ofxp.CapabilityDescriptor {
  const cached = descriptors.get(item.id)
  if (cached) return cached
  const inputSchema = item.inputSchema ?? (item.schema
    ? Schema.toJsonSchemaDocument(item.schema, { additionalProperties: false }).schema
    : {})
  const broker = BrokerContract.describe({
    broker: "ofxp.capability",
    target: item.id,
    targetField: "capability",
    description: item.description,
    schema: inputSchema,
  })
  const descriptor: Ofxp.CapabilityDescriptor = {
    ...broker,
    broker: "ofxp.capability",
    target: item.id,
    invocation: { ...broker.invocation, target: item.id, targetField: "capability", argsField: "args" },
    rules: [...broker.rules],
    capability: catalogRow(item),
  }
  descriptors.set(item.id, descriptor)
  return descriptor
}

function failure(
  code: Ofxp.ErrorCode,
  message: string,
  invocationID?: Ofxp.InvocationID,
  retryable = false,
): Ofxp.FailureResponse {
  return {
    ok: false,
    error: {
      code,
      message: message.slice(0, 1024),
      ...(invocationID ? { invocationID } : {}),
      retryable,
    },
  }
}

function errorResponse(error: unknown, invocationID?: Ofxp.InvocationID): Ofxp.FailureResponse {
  if (error instanceof OfxpPeer.OfxpPeerSchema.NotFoundError) {
    return failure("PAIRING_REQUIRED", "This OFXP peer is not paired on the target machine", invocationID)
  }
  if (error instanceof OfxpPeer.OfxpPeerSchema.StaleRevisionError) {
    return failure("STALE_GRANT", error.message, invocationID, true)
  }
  if (error instanceof OfxpPeer.OfxpPeerSchema.AuthorityDeniedError) {
    if (error.reason === "peer_revoked") return failure("PEER_REVOKED", error.message, invocationID)
    if (error.reason === "root_required") return failure("ROOT_REQUIRED", error.message, invocationID)
    if (error.reason === "root_not_found") return failure("ROOT_NOT_FOUND", error.message, invocationID)
    if (error.reason === "root_changed") return failure("ROOT_CHANGED", error.message, invocationID)
    return failure("AUTHORITY_DENIED", error.message, invocationID)
  }
  if (error instanceof OfxpPeer.OfxpPeerSchema.PeerAccessDeniedError) {
    if (error.reason === "peer_revoked") return failure("PEER_REVOKED", error.message, invocationID)
    return failure("AUTHORITY_DENIED", error.message, invocationID)
  }
  if (error instanceof OfxpRoot.InvalidPathError) return failure("INVALID_REQUEST", error.message, invocationID)
  if (error instanceof OfxpRoot.RootChangedError) return failure("ROOT_CHANGED", error.message, invocationID)
  if (error instanceof ExchangeRead.InvalidArgument) return failure("INVALID_REQUEST", error.message, invocationID)
  if (error instanceof ExchangeRead.Cancelled) return failure("CANCELLED", error.message, invocationID, true)
  if (error instanceof ExchangeRead.Conflict) return failure("CONFLICT", error.message, invocationID, true)
  if (error instanceof ExchangeRead.DependencyUnavailable) {
    return failure("DEPENDENCY_UNAVAILABLE", error.message, invocationID, true)
  }
  if (error instanceof ExchangeError.InvalidArgument) return failure("INVALID_REQUEST", error.message, invocationID)
  if (error instanceof ExchangeError.NotFound) return failure("NOT_FOUND", error.message, invocationID)
  if (error instanceof ExchangeError.Cancelled) return failure("CANCELLED", error.message, invocationID, true)
  if (error instanceof ExchangeError.Conflict) return failure("CONFLICT", error.message, invocationID, true)
  if (error instanceof ExchangeError.AuthorityDenied) return failure("AUTHORITY_DENIED", error.message, invocationID)
  if (error instanceof ExchangeError.PathEscape) return failure("INVALID_REQUEST", error.message, invocationID)
  if (error instanceof ExchangeError.DependencyUnavailable) {
    return failure("DEPENDENCY_UNAVAILABLE", error.message, invocationID, true)
  }
  if (error instanceof ExchangeError.AmbiguousCommit) {
    return failure("AMBIGUOUS_COMMIT", error.message, invocationID)
  }
  if (error instanceof OfxpInvocation.OfxpInvocationSchema.CollisionError) {
    return failure("CONFLICT", error.message, invocationID)
  }
  if (error instanceof OfxpInvocation.OfxpInvocationSchema.ValidationError) {
    return failure("INVALID_REQUEST", error.message, invocationID)
  }
  if (error instanceof OfxpInvocation.OfxpInvocationSchema.InvalidTransitionError) {
    return failure("CONFLICT", error.message, invocationID)
  }
  if (error instanceof OfxpInvocation.OfxpInvocationSchema.NotFoundError) {
    return failure("NOT_FOUND", error.message, invocationID)
  }
  return failure("INTERNAL", "OFXP capability execution failed", invocationID, true)
}

function success(
  capability: Ofxp.CapabilityID,
  rootID: Ofxp.RootID | undefined,
  grantRevision: number,
  execution: {
    readonly title?: string
    readonly output: string
    readonly attachments?: readonly Schema.Schema.Type<typeof Ofxp.CapabilityAttachment>[]
    readonly media?: readonly Schema.Schema.Type<typeof Ofxp.CapabilityImage>[]
    readonly metadata?: Readonly<Record<string, unknown>>
  },
): Ofxp.CapabilityResponse {
  const outputTruncated = execution.output.length > MAX_RESULT_OUTPUT_CHARS
  const output = outputTruncated
    ? JSON.stringify({
        truncated: true,
        originalLength: execution.output.length,
        message: "The remote result exceeded the OFXP result limit and was omitted. Narrow the request; reconcile the original InvocationID before taking further action on a mutation.",
      })
    : execution.output
  return {
    ok: true,
    result: {
      title: (execution.title ?? capability).slice(0, 512),
      output,
      ...(execution.attachments?.length ? { attachments: [...execution.attachments] } : {}),
      ...(execution.media?.length ? { media: [...execution.media] } : {}),
      metadata: {
        ...execution.metadata,
        ...(outputTruncated ? { outputTruncated: true } : {}),
        capability,
        ...(rootID ? { rootID } : {}),
        grantRevision,
      },
    },
  }
}

/**
 * Every OFXP read/write/edit/patch record is produced by the shared exchange
 * kernel, so this boundary's only job is to hand that kernel the two facts it
 * cannot prove for itself: the granted root's canonical `rootPath` (which
 * becomes the record's `projectFolder`) and the authenticated principal key
 * (which becomes `sourceRef`).
 *
 * Both are already re-verified by the `peers.authorize` + `roots.resolve` pair
 * that admitted this exact call, and both are derived by `OfxpAttribution`
 * rather than spelled here. Nothing in this file constructs a CodingActivity
 * record directly, which is what keeps every remote file operation attributed
 * exactly once.
 */
export interface Interface {
  readonly dispatch: (
    peer: PeerCertificateIdentity,
    method: string,
    body: unknown,
    signal?: AbortSignal,
  ) => Effect.Effect<unknown>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/OfxpCapability") {}
export const use = serviceUse(Service)

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const peers = yield* OfxpPeer.Service
    const sessionControl = yield* OxpSessionControl.Service
    const database = yield* Database.Service
    const inspection = yield* SessionInspection.Service
    const roots = yield* OfxpRoot.Service
    const fs = yield* FSUtil.Service
    const ripgrep = yield* Ripgrep.Service
    const invocations = yield* OfxpInvocation.Service
    const symbols = yield* Symbols.Service
    const http = yield* HttpClient.HttpClient
    const flags = yield* RuntimeFlags.Service
    const app = yield* AppProcess.Service
    const dockerRunner = yield* DockerProcess.Service
    const browser = yield* BrowserHostBroker.Service
    const processCapability = yield* OfxpProcessCapability.Service
    const grounding = yield* ExchangeGrounding.Service
    const definitions: readonly Definition[] = DEFINITIONS
    const definitionByID = new Map<Ofxp.CapabilityID, Definition>(definitions.map((item) => [item.id, item]))
    const descriptors = new Map<Ofxp.CapabilityID, Ofxp.CapabilityDescriptor>()

    const rootList = Effect.fn("OfxpCapability.rootList")(function* (peer: PeerCertificateIdentity) {
      yield* peers.access(peer.peerID)
      const publicRoots = yield* peers.roots(peer.peerID)
      return { ok: true, roots: publicRoots.slice(0, 128) } satisfies Ofxp.RootListResponse
    })

    const capabilityList = Effect.fn("OfxpCapability.list")(function* (peer: PeerCertificateIdentity, body: unknown) {
      const request = yield* Effect.try({
        try: () => Schema.decodeUnknownSync(Ofxp.CapabilityListRequest)(body ?? {}, { onExcessProperty: "error" }),
        catch: () => new ExchangeError.InvalidArgument({ detail: "OFXP capability list request is invalid" }),
      })
      const access = yield* peers.access(peer.peerID)
      if (request.rootID) {
        const publicRoots = yield* peers.roots(peer.peerID)
        if (!publicRoots.some((root) => root.id === request.rootID)) {
          return failure("ROOT_NOT_FOUND", `OFXP root is not approved for peer ${peer.peerID}`)
        }
      }
      return {
        ok: true,
        capabilities: definitions.filter((item) => discoverable(access.grant, item)).map(catalogRow),
      } satisfies Ofxp.CapabilityListResponse
    })

    const capabilityDescribe = Effect.fn("OfxpCapability.describe")(function* (peer: PeerCertificateIdentity, body: unknown) {
      const request = yield* Effect.try({
        try: () => Schema.decodeUnknownSync(Ofxp.CapabilityDescribeRequest)(body, { onExcessProperty: "error" }),
        catch: () => new ExchangeError.InvalidArgument({ detail: "OFXP capability describe request is invalid" }),
      })
      const access = yield* peers.access(peer.peerID)
      const item = definitionByID.get(request.capability)
      if (!item) return failure("NOT_FOUND", `Unknown OFXP capability: ${request.capability}`)
      if (!discoverable(access.grant, item)) {
        return failure("AUTHORITY_DENIED", `OFXP peer lacks authority to discover ${item.id}`)
      }
      return { ok: true, descriptor: descriptorOf(item, descriptors) } satisfies Ofxp.CapabilityDescribeResponse
    })

    const receiptGet = Effect.fn("OfxpCapability.receiptGet")(function* (peer: PeerCertificateIdentity, body: unknown) {
      const request = yield* Effect.try({
        try: () => Schema.decodeUnknownSync(Ofxp.ReceiptGetRequest)(body, { onExcessProperty: "error" }),
        catch: () => new ExchangeError.InvalidArgument({ detail: "OFXP receipt request is invalid" }),
      })
      const record = yield* peers.get(peer.peerID)
      if (record.info.revokedAt !== undefined) {
        return failure("PEER_REVOKED", `OFXP peer is revoked: ${peer.peerID}`, request.invocationID)
      }
      if (record.info.rekeyState !== "stable") {
        return failure("AUTHORITY_DENIED", `OFXP peer requires re-key confirmation: ${peer.peerID}`, request.invocationID)
      }
      const receipt = yield* invocations.get(peer.peerID, request.invocationID)
      return { ok: true, receipt } satisfies Ofxp.ReceiptGetResponse
    })

    const read = Effect.fn("OfxpCapability.read")(function* (
      peer: PeerCertificateIdentity,
      call: Ofxp.CapabilityCall,
      signal?: AbortSignal,
    ) {
      if (call.context.sourcePeerID !== peer.peerID) {
        return failure("IDENTITY_MISMATCH", "Invocation source peer does not match the authenticated TLS peer", call.context.invocationID)
      }
      if (call.context.plane !== "augmentation") {
        return failure("INVALID_REQUEST", "Read capability requires the augmentation plane", call.context.invocationID)
      }
      const args = yield* Effect.try({
        try: () => Schema.decodeUnknownSync(ReadArgs)(call.args, { onExcessProperty: "error" }),
        catch: () => new ExchangeRead.InvalidArgument({ detail: "OFXP read arguments are invalid" }),
      })
      const admission = yield* peers.authorize({ peerID: peer.peerID, capability: "read", rootID: call.rootID })
      const resolved = yield* roots.resolve(admission, args.path)
      const execution = yield* ExchangeRead.execute(
        fs,
        {
          path: resolved.path,
          displayPath: resolved.virtualPath,
           action: args.action,
           offset: args.offset,
           limit: args.limit,
           columnOffset: args.columnOffset,
           expectedFingerprint: args.expectedFingerprint,
           signal,
           projectionMarker: "<note>OFXP read output truncated; narrow the read window</note>",
          attribution: OfxpAttribution.attribution(resolved, peer, call),
        },
        {
          revalidate: () =>
            peers.authorize({
              peerID: peer.peerID,
              capability: "read",
              rootID: call.rootID,
              expectedGrantRevision: admission.grantRevision,
            }),
        },
      )
      if (execution.fingerprint) {
        grounding.scoped(OfxpPrincipal.key(peer.peerID, call.context)).note(resolved.rootID, resolved.path, execution.fingerprint)
      }
      return success("read", call.rootID, admission.grantRevision, {
        ...execution.result,
        metadata: {
          ...execution.result.metadata,
          ...(execution.fingerprint ? { fingerprint: execution.fingerprint } : {}),
          ...(execution.fingerprint ? { grounded: true, groundingKind: "file-fingerprint", editRangeVerified: false } : {}),
        },
      })
    })

    const find = Effect.fn("OfxpCapability.find")(function* (
      peer: PeerCertificateIdentity,
      call: Ofxp.CapabilityCall,
      signal?: AbortSignal,
    ) {
      if (call.context.sourcePeerID !== peer.peerID) {
        return failure("IDENTITY_MISMATCH", "Invocation source peer does not match the authenticated TLS peer", call.context.invocationID)
      }
      if (call.context.plane !== "augmentation") {
        return failure("INVALID_REQUEST", "Find capability requires the augmentation plane", call.context.invocationID)
      }
      const args = yield* Effect.try({
        try: () => Schema.decodeUnknownSync(FindArgs)(call.args, { onExcessProperty: "error" }),
        catch: () => new ExchangeError.InvalidArgument({ detail: "OFXP find arguments are invalid" }),
      })
      const admission = yield* peers.authorize({ peerID: peer.peerID, capability: "read", rootID: call.rootID })
      const resolved = yield* roots.resolve(admission, args.path)
      const execution = yield* ExchangeFind.execute(
        { fs, ripgrep },
        {
          path: resolved.path,
          rootLabel: resolved.alias,
          glob: args.glob,
          grep: args.grep,
          include: args.include,
          signal,
          projectionMarker: "<note>OFXP find output truncated; narrow the path or pattern</note>",
          toDisplayPath: (value) => OfxpRoot.toVirtualPath(resolved, value),
        },
        {
          revalidate: () =>
            peers.authorize({
              peerID: peer.peerID,
              capability: "read",
              rootID: call.rootID,
              expectedGrantRevision: admission.grantRevision,
            }),
        },
      )
      return success("find", call.rootID, admission.grantRevision, execution)
    })

    const project = Effect.fn("OfxpCapability.project")(function* (
      peer: PeerCertificateIdentity,
      call: Ofxp.CapabilityCall,
      signal?: AbortSignal,
    ) {
      if (call.context.sourcePeerID !== peer.peerID) {
        return failure("IDENTITY_MISMATCH", "Invocation source peer does not match the authenticated TLS peer", call.context.invocationID)
      }
      if (call.context.plane !== "augmentation") {
        return failure("INVALID_REQUEST", "Project capability requires the augmentation plane", call.context.invocationID)
      }
      const args = yield* Effect.try({
        try: () => Schema.decodeUnknownSync(ProjectArgs)(call.args, { onExcessProperty: "error" }),
        catch: () => new ExchangeError.InvalidArgument({ detail: "OFXP project arguments are invalid" }),
      })
      const admission = yield* peers.authorize({ peerID: peer.peerID, capability: "read", rootID: call.rootID })
      const resolved = yield* roots.resolve(admission, args.path)
      const execution = yield* ExchangeProject.execute(
        ripgrep,
        {
          root: resolved.rootPath,
          scope: resolved.path,
          displayPath: resolved.virtualPath,
          rootLabel: resolved.alias,
          action: args.action,
          depth: args.depth,
          maxEntries: args.maxEntries,
          recent: args.recent,
          signal,
          projectionMarker: "<note>OFXP project output truncated; narrow the project path or request</note>",
        },
        {
          revalidate: () =>
            peers.authorize({
              peerID: peer.peerID,
              capability: "read",
              rootID: call.rootID,
              expectedGrantRevision: admission.grantRevision,
            }),
        },
      )
      return success("project", call.rootID, admission.grantRevision, execution)
    })

    const write = Effect.fn("OfxpCapability.write")(function* (
      peer: PeerCertificateIdentity,
      call: Ofxp.CapabilityCall,
      signal?: AbortSignal,
    ) {
      if (call.context.sourcePeerID !== peer.peerID) {
        return failure("IDENTITY_MISMATCH", "Invocation source peer does not match the authenticated TLS peer", call.context.invocationID)
      }
      if (call.context.plane !== "augmentation") {
        return failure("INVALID_REQUEST", "Write capability requires the augmentation plane", call.context.invocationID)
      }
      const args = yield* Effect.try({
        try: () => Schema.decodeUnknownSync(WriteArgs)(call.args, { onExcessProperty: "error" }),
        catch: () => new ExchangeError.InvalidArgument({ detail: "OFXP write arguments are invalid" }),
      })
      const admission = yield* peers.authorize({ peerID: peer.peerID, capability: "write", rootID: call.rootID })
      const resolved = yield* roots.resolve(admission, args.path, { allowMissing: true })
      const requestDigest = digestParts([
        "ofxp-capability-v1",
        "write",
        resolved.rootID,
        args.path,
        args.content,
        args.expectedFingerprint ?? "",
      ])
      const admitted = yield* invocations.admit({
        invocationID: call.context.invocationID,
        sourcePeerID: peer.peerID,
        operation: "write",
        commitClass: "idempotent_mutation",
        requestDigest,
        targetRef: resolved.virtualPath,
      })

      if (!admitted.fresh) {
        const receipt = admitted.receipt
        if (receipt.state === "committed") {
          return success("write", call.rootID, admission.grantRevision, {
            title: resolved.virtualPath,
            output: `OFXP write invocation ${receipt.invocationID} was already committed; no duplicate mutation was executed.`,
            metadata: { path: resolved.virtualPath, duplicate: true, receipt },
          })
        }
        if (receipt.state === "cancelled") {
          return failure("CANCELLED", `OFXP write invocation ${receipt.invocationID} was already cancelled`, receipt.invocationID)
        }
        if (receipt.state === "failed") {
          return failure("CONFLICT", `OFXP write invocation ${receipt.invocationID} already failed; use a new invocation ID`, receipt.invocationID)
        }
        if (receipt.state === "started" && !receipt.resultDigest) {
          return failure(
            "AMBIGUOUS_COMMIT",
            `OFXP write invocation ${receipt.invocationID} crossed its mutation-start boundary without a reconcilable post-state digest; do not retry the mutation blindly`,
            receipt.invocationID,
          )
        }
        if (receipt.resultDigest) {
          const stat = yield* fs.stat(resolved.path).pipe(Effect.catch(() => Effect.succeed(undefined)))
          const bytes = stat?.type === "File"
            ? yield* fs.readFile(resolved.path).pipe(Effect.catch(() => Effect.succeed(undefined)))
            : undefined
          if (bytes && fileDigest(bytes) === receipt.resultDigest) {
            const settled = yield* invocations.settle({
              invocationID: receipt.invocationID,
              state: "committed",
              targetRef: resolved.virtualPath,
              resultDigest: receipt.resultDigest,
            })
            return success("write", call.rootID, admission.grantRevision, {
              title: resolved.virtualPath,
              output: `Reconciled OFXP write invocation ${receipt.invocationID}: the intended post-state is present; no duplicate mutation was executed.`,
              metadata: { path: resolved.virtualPath, duplicate: true, reconciled: true, receipt: settled },
            })
          }
          return failure(
            "AMBIGUOUS_COMMIT",
            `OFXP write invocation ${receipt.invocationID} crossed its durable prepare boundary, but the intended post-state cannot be proven; do not retry with a new invocation until reconciled`,
            receipt.invocationID,
          )
        }
        // A duplicate receipt that is still merely admitted never crossed the
        // mutation-start boundary; resuming the SAME invocation is safe.
      }

      const executed = yield* ExchangeWrite.execute(
        fs,
        {
          path: resolved.path,
          displayPath: resolved.virtualPath,
          content: args.content,
          expectedFingerprint: args.expectedFingerprint,
          signal,
          projectionMarker: "<note>OFXP write diff truncated; inspect the remote file for complete post-state</note>",
          attribution: OfxpAttribution.attribution(resolved, peer, call),
        },
        {
          beforeCommit: ({ targetRef, resultDigest }) =>
            invocations.prepare({ invocationID: call.context.invocationID, targetRef, resultDigest }),
          revalidate: () =>
            Effect.gen(function* () {
              const fresh = yield* peers.authorize({
                peerID: peer.peerID,
                capability: "write",
                rootID: call.rootID,
                expectedGrantRevision: admission.grantRevision,
              })
              const target = yield* roots.resolve(fresh, args.path, { allowMissing: true })
              if (FSUtil.normalizePath(target.path) !== FSUtil.normalizePath(resolved.path)) {
                return yield* new OfxpRoot.RootChangedError({ detail: "OFXP write target identity changed before commit" })
              }
            }),
          onCommitted: ({ targetRef, resultDigest }) =>
            invocations.settle({
              invocationID: call.context.invocationID,
              state: "committed",
              targetRef,
              resultDigest,
            }),
        },
      ).pipe(
        Effect.tapError((error) => {
          if (error instanceof ExchangeError.AmbiguousCommit) return Effect.void
          const state = error instanceof ExchangeError.Cancelled ? "cancelled" : "failed"
          return invocations
            .settle({ invocationID: call.context.invocationID, state })
            .pipe(Effect.catch(() => Effect.void), Effect.asVoid)
        }),
      )

      if (!executed.mutation.committed) {
        yield* invocations.settle({
          invocationID: call.context.invocationID,
          state: "committed",
          targetRef: resolved.virtualPath,
          resultDigest: executed.resultDigest,
        })
      }
      return success("write", call.rootID, admission.grantRevision, {
        ...executed.result,
        metadata: {
          ...executed.result.metadata,
          resultDigest: executed.resultDigest,
          invocationID: call.context.invocationID,
        },
      })
    })

    const symbolsCapability = Effect.fn("OfxpCapability.symbols")(function* (
      peer: PeerCertificateIdentity,
      call: Ofxp.CapabilityCall,
      signal?: AbortSignal,
    ) {
      const execution = yield* OfxpSymbolsCapability.execute({ peers, roots, symbols }, peer, call, signal)
      return success("symbols", call.rootID, execution.grantRevision, execution)
    })

    const skillCapability = Effect.fn("OfxpCapability.skill")(function* (
      peer: PeerCertificateIdentity,
      call: Ofxp.CapabilityCall,
      signal?: AbortSignal,
    ) {
      const execution = yield* OfxpSkillCapability.execute({ peers, roots, fs }, peer, call, signal)
      return success("skill", call.rootID, execution.grantRevision, execution)
    })

    const webCapability = Effect.fn("OfxpCapability.web")(function* (
      peer: PeerCertificateIdentity,
      call: Ofxp.CapabilityCall,
      signal?: AbortSignal,
    ) {
      const execution = yield* OfxpWebCapability.execute({ peers, http, flags }, peer, call, signal)
      return success("web", call.rootID, execution.grantRevision, execution)
    })

    const lspCapability = Effect.fn("OfxpCapability.lsp")(function* (
      peer: PeerCertificateIdentity,
      call: Ofxp.CapabilityCall,
      signal?: AbortSignal,
    ) {
      const execution = yield* OfxpLspCapability.execute({ peers, roots }, peer, call, signal)
      return success("lsp", call.rootID, execution.grantRevision, execution)
    })

    const gitCapability = Effect.fn("OfxpCapability.git")(function* (
      peer: PeerCertificateIdentity,
      call: Ofxp.CapabilityCall,
      signal?: AbortSignal,
    ) {
      const execution = yield* OfxpGitCapability.execute({ peers, roots, invocations, app }, peer, call, signal)
      return success("git", call.rootID, execution.grantRevision, execution)
    })

    const browserCapability = Effect.fn("OfxpCapability.browser")(function* (
      peer: PeerCertificateIdentity,
      call: Ofxp.CapabilityCall,
      signal?: AbortSignal,
    ) {
      const execution = yield* OfxpBrowserCapability.execute({ peers, roots, invocations, broker: browser }, peer, call, signal)
      return success("browser", call.rootID, execution.grantRevision, execution)
    })

    const editCapability = Effect.fn("OfxpCapability.edit")(function* (
      peer: PeerCertificateIdentity,
      call: Ofxp.CapabilityCall,
      signal?: AbortSignal,
    ) {
      const execution = yield* OfxpEditCapability.execute({ peers, roots, invocations, grounding, fs }, peer, call, signal)
      return success("edit", call.rootID, execution.grantRevision, execution)
    })

    const patchCapability = Effect.fn("OfxpCapability.patch")(function* (
      peer: PeerCertificateIdentity,
      call: Ofxp.CapabilityCall,
      signal?: AbortSignal,
    ) {
      const execution = yield* OfxpPatchCapability.execute({ peers, roots, invocations, grounding, fs }, peer, call, signal)
      return success("patch", call.rootID, execution.grantRevision, execution)
    })

    const process = Effect.fn("OfxpCapability.process")(function* (
      peer: PeerCertificateIdentity,
      call: Ofxp.CapabilityCall,
      signal?: AbortSignal,
    ) {
      const execution = yield* processCapability.execute(peer, call, signal)
      return success("process", call.rootID, execution.grantRevision, execution)
    })

    const sympyCapability = Effect.fn("OfxpCapability.sympy")(function* (
      peer: PeerCertificateIdentity,
      call: Ofxp.CapabilityCall,
      signal?: AbortSignal,
    ) {
      const execution = yield* OfxpSympyCapability.execute(
        { peers, roots, process: processCapability },
        peer,
        call,
        signal,
      )
      return success("sympy", call.rootID, execution.grantRevision, execution)
    })

    const typecheckCapability = Effect.fn("OfxpCapability.typecheck")(function* (
      peer: PeerCertificateIdentity,
      call: Ofxp.CapabilityCall,
      signal?: AbortSignal,
    ) {
      const execution = yield* OfxpTypecheckCapability.execute(
        { peers, roots, process: processCapability },
        peer,
        call,
        signal,
      )
      return success("typecheck", call.rootID, execution.grantRevision, execution)
    })

    const testCapability = Effect.fn("OfxpCapability.test")(function* (
      peer: PeerCertificateIdentity,
      call: Ofxp.CapabilityCall,
      signal?: AbortSignal,
    ) {
      const execution = yield* OfxpTestCapability.execute(
        { peers, roots, invocations, process: processCapability, fs, rg: ripgrep },
        peer,
        call,
        signal,
      )
      return success("test", call.rootID, execution.grantRevision, execution)
    })

    const archiveCapability = Effect.fn("OfxpCapability.archive")(function* (
      peer: PeerCertificateIdentity,
      call: Ofxp.CapabilityCall,
      signal?: AbortSignal,
    ) {
      const execution = yield* OfxpArchiveCapability.execute(
        { peers, roots, invocations, process: processCapability, fs },
        peer,
        call,
        signal,
      )
      return success("archive", call.rootID, execution.grantRevision, execution)
    })

    const downloadCapability = Effect.fn("OfxpCapability.download")(function* (
      peer: PeerCertificateIdentity,
      call: Ofxp.CapabilityCall,
      signal?: AbortSignal,
    ) {
      const execution = yield* OfxpDownloadCapability.execute(
        { peers, roots, invocations }, peer, call, signal,
      )
      return success("download", call.rootID, execution.grantRevision, execution)
    })

    const pdfCapability = Effect.fn("OfxpCapability.pdf")(function* (
      peer: PeerCertificateIdentity,
      call: Ofxp.CapabilityCall,
      signal?: AbortSignal,
    ) {
      const execution = yield* OfxpPdfCapability.run({ peers, roots }, peer, call, signal)
      return success("pdf", call.rootID, execution.grantRevision, execution)
    })

    const jsonCapability = Effect.fn("OfxpCapability.json")(function* (
      peer: PeerCertificateIdentity,
      call: Ofxp.CapabilityCall,
      signal?: AbortSignal,
    ) {
      const execution = yield* OfxpJsonCapability.execute(
        { peers, roots, invocations, grounding, fs },
        peer,
        call,
        signal,
      )
      return success("json", call.rootID, execution.grantRevision, execution)
    })

    const sqliteCapability = Effect.fn("OfxpCapability.sqlite")(function* (
      peer: PeerCertificateIdentity,
      call: Ofxp.CapabilityCall,
      signal?: AbortSignal,
    ) {
      const execution = yield* OfxpSqliteCapability.execute(
        { peers, roots, invocations },
        peer,
        call,
        signal,
      )
      return success("sqlite", call.rootID, execution.grantRevision, execution)
    })

    const memoryCapability = Effect.fn("OfxpCapability.memory")(function* (
      peer: PeerCertificateIdentity,
      call: Ofxp.CapabilityCall,
      signal?: AbortSignal,
    ) {
      const execution = yield* OfxpMemoryCapability.execute(
        { peers, roots, invocations },
        peer,
        call,
        signal,
      )
      return success("memory", call.rootID, execution.grantRevision, execution)
    })

    const refactorCapability = Effect.fn("OfxpCapability.refactor")(function* (
      peer: PeerCertificateIdentity,
      call: Ofxp.CapabilityCall,
      signal?: AbortSignal,
    ) {
      const execution = yield* OfxpRefactorCapability.execute(
        { peers, roots, invocations, process: processCapability, app, fs },
        peer,
        call,
        signal,
      )
      return success("refactor", call.rootID, execution.grantRevision, execution)
    })

    const validatePrincipal = (peer: PeerCertificateIdentity, call: Ofxp.CapabilityCall): Ofxp.CapabilityResponse | undefined => {
      if (call.context.sourcePeerID !== peer.peerID) {
        return failure("IDENTITY_MISMATCH", "Invocation source peer does not match the authenticated TLS peer", call.context.invocationID)
      }
      const legacySession = call.context.sourceSessionID !== undefined
      const explicitSource = call.context.source !== undefined
      if (legacySession === explicitSource) {
        return failure(
          "INVALID_REQUEST",
          "Invocation provenance must contain exactly one sourceSessionID or source principal",
          call.context.invocationID,
        )
      }
      return undefined
    }

    const dispatch: Interface["dispatch"] = Effect.fn("OfxpCapability.dispatch")(function* (
      peer: PeerCertificateIdentity,
      method: string,
      body: unknown,
      signal?: AbortSignal,
    ) {
      if (method === "root.list") {
        return yield* rootList(peer).pipe(Effect.catch((error) => Effect.succeed(errorResponse(error))))
      }
      if (method === "capability.list") {
        return yield* capabilityList(peer, body).pipe(Effect.catch((error) => Effect.succeed(errorResponse(error))))
      }
      if (method === "capability.describe") {
        return yield* capabilityDescribe(peer, body).pipe(Effect.catch((error) => Effect.succeed(errorResponse(error))))
      }
      if (method === "receipt.get") {
        return yield* receiptGet(peer, body).pipe(Effect.catch((error) => Effect.succeed(errorResponse(error))))
      }
      if (method !== "capability.call") return failure("NOT_FOUND", `Unknown OFXP application method: ${method}`)
      let invocationID: Ofxp.InvocationID | undefined
      return yield* Effect.gen(function* () {
        const call = yield* Effect.try({
          try: () => Schema.decodeUnknownSync(Ofxp.CapabilityCall)(body, { onExcessProperty: "error" }),
          catch: () => new ExchangeRead.InvalidArgument({ detail: "OFXP capability call is invalid" }),
        })
        invocationID = call.context.invocationID
        const item = definitionByID.get(call.capability)
        if (!item) return failure("NOT_FOUND", `OFXP capability is not available: ${call.capability}`, invocationID)
        const descriptor = descriptorOf(item, descriptors)
        if (call.context.plane !== planeOf(item)) {
          return failure(
            "INVALID_REQUEST",
            `OFXP capability ${call.capability} requires the ${planeOf(item)} plane`,
            invocationID,
          )
        }
        if (call.contract !== descriptor.contract) {
          return failure(
            "STALE_CONTRACT",
            `OFXP capability contract is stale for ${call.capability}; describe the capability again before calling it`,
            invocationID,
          )
        }
        const principalFailure = validatePrincipal(peer, call)
        if (principalFailure) return principalFailure
        switch (call.capability) {
          case "session.list": {
            const args = yield* Effect.try({
              try: () => Schema.decodeUnknownSync(SessionListArgs)(call.args, { onExcessProperty: "error" }),
              catch: () => new ExchangeError.InvalidArgument({ detail: "OFXP Session list arguments are invalid" }),
            })
            const execution = yield* OfxpSessionSupervision.execute(
              { peers, roots, inspection, db: database.db },
              peer.peerID,
              { action: "session.list", ...args, ...(call.rootID ? { rootID: call.rootID } : {}) },
              signal,
            )
            return success(call.capability, call.rootID, execution.grantRevision, execution)
          }
          case "session.get":
          case "session.selection":
          case "session.children": {
            const args = yield* Effect.try({
              try: () => Schema.decodeUnknownSync(call.capability === "session.children" ? SessionChildrenArgs : SessionTargetArgs)(call.args, { onExcessProperty: "error" }),
              catch: () => new ExchangeError.InvalidArgument({ detail: "OFXP Session target arguments are invalid" }),
            })
            const execution = yield* OfxpSessionSupervision.execute(
              { peers, roots, inspection, db: database.db },
              peer.peerID,
              { action: call.capability, ...args, ...(call.rootID ? { rootID: call.rootID } : {}) },
              signal,
            )
            return success(call.capability, call.rootID, execution.grantRevision, execution)
          }
          case "session.messages": {
            const args = yield* Effect.try({
              try: () => Schema.decodeUnknownSync(SessionMessagesArgs)(call.args, { onExcessProperty: "error" }),
              catch: () => new ExchangeError.InvalidArgument({ detail: "OFXP Session message arguments are invalid" }),
            })
            const execution = yield* OfxpSessionSupervision.execute(
              { peers, roots, inspection, db: database.db },
              peer.peerID,
              { action: "session.messages", ...args, ...(call.rootID ? { rootID: call.rootID } : {}) },
              signal,
            )
            return success(call.capability, call.rootID, execution.grantRevision, execution)
          }
          case "session.context": {
            const args = yield* Effect.try({
              try: () => Schema.decodeUnknownSync(SessionTargetArgs)(call.args, { onExcessProperty: "error" }),
              catch: () => new ExchangeError.InvalidArgument({ detail: "OFXP Session context arguments are invalid" }),
            })
            const execution = yield* OfxpSessionSupervision.execute(
              { peers, roots, inspection, db: database.db },
              peer.peerID,
              { action: "session.context", ...args, ...(call.rootID ? { rootID: call.rootID } : {}) },
              signal,
            )
            return success(call.capability, call.rootID, execution.grantRevision, execution)
          }
          case "session.recall": {
            const args = yield* Effect.try({
              try: () => Schema.decodeUnknownSync(SessionRecallArgs)(call.args, { onExcessProperty: "error" }),
              catch: () => new ExchangeError.InvalidArgument({ detail: "OFXP Session recall arguments are invalid" }),
            })
            const execution = yield* OfxpSessionSupervision.execute(
              { peers, roots, inspection, db: database.db },
              peer.peerID,
              { action: "session.recall", ...args, ...(call.rootID ? { rootID: call.rootID } : {}) },
              signal,
            )
            return success(call.capability, call.rootID, execution.grantRevision, execution)
          }
          case "session.read": {
            const args = yield* Effect.try({
              try: () => Schema.decodeUnknownSync(SessionReadArgs)(call.args, { onExcessProperty: "error" }),
              catch: () => new ExchangeError.InvalidArgument({ detail: "OFXP Session read arguments are invalid" }),
            })
            const execution = yield* OfxpSessionSupervision.execute(
              { peers, roots, inspection, db: database.db },
              peer.peerID,
              { action: "session.read", ...args, ...(call.rootID ? { rootID: call.rootID } : {}) },
              signal,
            )
            return success(call.capability, call.rootID, execution.grantRevision, execution)
          }
          case "session.search": {
            const params = yield* Effect.try({
              try: () => Schema.decodeUnknownSync(SessionSearchArgs)(call.args, { onExcessProperty: "error" }),
              catch: () => new ExchangeError.InvalidArgument({ detail: "OFXP Session search arguments are invalid" }),
            })
            const execution = yield* OfxpSessionSearch.execute(
              { db: database.db, scanDb: database.scanDb, withScanDb: database.withScanDb, peers, roots },
              peer.peerID,
              { ...params, ...(call.rootID ? { rootID: call.rootID } : {}) },
              signal,
            )
            return success("session.search", call.rootID, execution.metadata.grantRevision, {
              title: execution.title,
              output: execution.output,
              metadata: { ...execution.metadata, mutation: execution.mutation },
            })
          }
          case "request.list":
          case "request.permission.reply":
          case "request.question.answer":
          case "request.question.reject": {
            if (!call.rootID) {
              return failure("ROOT_REQUIRED", `${call.capability} requires one approved root`, invocationID)
            }
            const schema = call.capability === "request.permission.reply"
              ? RequestReplyArgs
              : call.capability === "request.question.answer"
                ? RequestQuestionAnswerArgs
                : call.capability === "request.question.reject"
                  ? RequestQuestionRejectArgs
                  : RequestTargetArgs
            const args = yield* Effect.try({
              try: () => Schema.decodeUnknownSync(schema)(call.args, { onExcessProperty: "error" }),
              catch: () => new ExchangeError.InvalidArgument({ detail: `OFXP ${call.capability} arguments are invalid` }),
            })
            if (call.capability !== "request.list") {
              const requestInput = { action: call.capability, rootID: call.rootID, ...args } as Exclude<OfxpRequestSupervision.Input, { readonly action: "request.list" }>
              const mutationInvocationID = call.context.invocationID
              const targetAdmission = yield* OfxpRequestSupervision.authorizeTarget(
                { peers, roots, inspection },
                peer.peerID,
                requestInput,
                signal,
              )
              const requestID = requestInput.requestID
              const targetRef = `request:${call.rootID}:${requestInput.sessionID}:${requestID}`
              const requestDigest = ExchangeRequestDigest.sha256("ofxp:request-supervision:v1", {
                rootID: call.rootID,
                capability: call.capability,
                args,
              })
              const admitted = yield* invocations.admit({
                invocationID: mutationInvocationID,
                sourcePeerID: peer.peerID,
                operation: call.capability,
                commitClass: "non_idempotent_mutation",
                requestDigest,
                targetRef,
              })
              if (!admitted.fresh && admitted.receipt.state !== "admitted") {
                yield* targetAdmission.revalidate()
                if (admitted.receipt.state === "committed") {
                  return success(call.capability, call.rootID, targetAdmission.grantRevision, {
                    title: "Remote Session request already settled",
                    output: `OFXP request invocation ${mutationInvocationID} was already committed; no duplicate settlement was performed.`,
                    metadata: { duplicate: true, receipt: admitted.receipt },
                  })
                }
                if (admitted.receipt.state === "cancelled") {
                  return failure("CANCELLED", `OFXP request invocation ${mutationInvocationID} was already cancelled`, mutationInvocationID)
                }
                if (admitted.receipt.state === "started") {
                  return failure("AMBIGUOUS_COMMIT", `OFXP request invocation ${mutationInvocationID} already crossed its settlement boundary; do not settle it again blindly`, mutationInvocationID)
                }
                return failure("CONFLICT", `OFXP request invocation ${mutationInvocationID} already settled as ${admitted.receipt.state}; use a new invocation ID`, mutationInvocationID)
              }
              let started = false
              const beforeMutation = Effect.fnUntraced(function* () {
                const claimed = yield* invocations.claimStart({ invocationID: mutationInvocationID, targetRef })
                if (!claimed.fresh) {
                  return yield* new ExchangeError.AmbiguousCommit({
                    detail: `OFXP request invocation ${mutationInvocationID} crossed its settlement boundary; do not replay it blindly`,
                    targetRef,
                  })
                }
                started = true
              })
              const execution = yield* OfxpRequestSupervision.execute(
                { peers, roots, inspection },
                peer.peerID,
                requestInput,
                signal,
                beforeMutation,
              ).pipe(
                Effect.catch((error) => error instanceof ExchangeError.Cancelled
                  ? started
                    ? Effect.fail(new ExchangeError.AmbiguousCommit({
                        detail: `OFXP request invocation ${mutationInvocationID} was cancelled after native settlement may have begun; reconcile its receipt before retrying`,
                        targetRef,
                      }))
                    : invocations.settle({ invocationID: mutationInvocationID, state: "cancelled", targetRef }).pipe(
                        Effect.andThen(Effect.fail(error)),
                      )
                  : Effect.fail(error)),
              )
              if (!started) {
                return failure("INVALID_REQUEST", `OFXP ${call.capability} did not cross its request settlement boundary`, mutationInvocationID)
              }
              const receipt = yield* invocations.settle({
                invocationID: mutationInvocationID,
                state: "committed",
                targetRef,
              })
              return success(call.capability, call.rootID, execution.grantRevision, {
                ...execution,
                metadata: { ...execution.metadata, receipt },
              })
            }
            const execution = yield* OfxpRequestSupervision.execute(
              { peers, roots, inspection },
              peer.peerID,
              { action: call.capability, rootID: call.rootID, ...args } as OfxpRequestSupervision.Input,
              signal,
            )
            return success(call.capability, call.rootID, execution.grantRevision, execution)
          }
          case "session.pause":
          case "session.resume":
          case "session.abort":
          case "session.archive":
          case "session.unarchive": {
            if (!call.rootID) return failure("ROOT_REQUIRED", `${call.capability} requires one approved root`, invocationID)
            const args = yield* Effect.try({
              try: () => Schema.decodeUnknownSync(SessionTargetArgs)(call.args, { onExcessProperty: "error" }),
              catch: () => new ExchangeError.InvalidArgument({ detail: `OFXP ${call.capability} arguments are invalid` }),
            })
            const controlInput = { action: call.capability, rootID: call.rootID, ...args } as OfxpSessionControl.Input
            const deps = { peers, roots, inspection, control: sessionControl }
            const targetAdmission = yield* OfxpSessionControl.authorizeTarget(deps, peer.peerID, controlInput, signal)
            const targetRef = `session:${call.rootID}:${controlInput.sessionID}:${call.capability}`
            const requestDigest = ExchangeRequestDigest.sha256("ofxp:session-control:v1", {
              rootID: call.rootID,
              capability: call.capability,
              args,
            })
            const mutationInvocationID = call.context.invocationID
            const admitted = yield* invocations.admit({
              invocationID: mutationInvocationID,
              sourcePeerID: peer.peerID,
              operation: call.capability,
              commitClass: "non_idempotent_mutation",
              requestDigest,
              targetRef,
            })
            if (!admitted.fresh && admitted.receipt.state !== "admitted") {
              yield* targetAdmission.revalidate()
              if (admitted.receipt.state === "committed") {
                return success(call.capability, call.rootID, targetAdmission.grantRevision, {
                  title: `Remote Session ${call.capability.slice("session.".length)} already committed`,
                  output: `OFXP Session invocation ${mutationInvocationID} was already committed; no duplicate control was executed.`,
                  metadata: { duplicate: true, receipt: admitted.receipt },
                })
              }
              if (admitted.receipt.state === "cancelled") return failure("CANCELLED", `OFXP Session invocation ${mutationInvocationID} was already cancelled`, mutationInvocationID)
              if (admitted.receipt.state === "started") return failure("AMBIGUOUS_COMMIT", `OFXP Session invocation ${mutationInvocationID} crossed its control boundary; do not retry blindly`, mutationInvocationID)
              return failure("CONFLICT", `OFXP Session invocation ${mutationInvocationID} already settled as ${admitted.receipt.state}`, mutationInvocationID)
            }
            let started = false
            const beforeMutation = Effect.fnUntraced(function* () {
              const claimed = yield* invocations.claimStart({ invocationID: mutationInvocationID, targetRef })
              if (!claimed.fresh) return yield* new ExchangeError.AmbiguousCommit({
                detail: `OFXP Session invocation ${mutationInvocationID} crossed its control boundary; do not replay it blindly`,
                targetRef,
              })
              started = true
            })
            const execution = yield* OfxpSessionControl.execute(deps, peer.peerID, controlInput, signal, beforeMutation).pipe(
              Effect.catch((error) => error instanceof ExchangeError.Cancelled
                ? started
                  ? Effect.fail(new ExchangeError.AmbiguousCommit({
                      detail: `OFXP Session invocation ${mutationInvocationID} was cancelled after native control may have begun; reconcile its receipt before retrying`,
                      targetRef,
                    }))
                  : invocations.settle({ invocationID: mutationInvocationID, state: "cancelled", targetRef }).pipe(
                      Effect.andThen(Effect.fail(error)),
                    )
                : Effect.fail(error)),
            )
            if (!started) return failure("INVALID_REQUEST", `${call.capability} did not cross its control boundary`, mutationInvocationID)
            const receipt = yield* invocations.settle({ invocationID: mutationInvocationID, state: "committed", targetRef })
            return success(call.capability, call.rootID, execution.grantRevision, {
              ...execution,
              metadata: { ...execution.metadata, receipt },
            })
          }
          case "session.delete": {
            if (!call.rootID) return failure("ROOT_REQUIRED", "session.delete requires one approved root", invocationID)
            const args = yield* Effect.try({
              try: () => Schema.decodeUnknownSync(SessionTargetArgs)(call.args, { onExcessProperty: "error" }),
              catch: () => new ExchangeError.InvalidArgument({ detail: "OFXP session.delete arguments are invalid" }),
            })
            const controlInput = { action: call.capability, rootID: call.rootID, ...args } as OfxpSessionControl.Input
            const deps = { peers, roots, inspection, control: sessionControl }
            const targetAdmission = yield* OfxpSessionControl.authorizeTarget(deps, peer.peerID, controlInput, signal)
            const targetRef = `session:${call.rootID}:${args.sessionID}:session.delete`
            const requestDigest = ExchangeRequestDigest.sha256("ofxp:session-delete:v1", {
              rootID: call.rootID,
              capability: call.capability,
              args,
            })
            const mutationInvocationID = call.context.invocationID
            const admitted = yield* invocations.admit({
              invocationID: mutationInvocationID,
              sourcePeerID: peer.peerID,
              operation: call.capability,
              commitClass: "non_idempotent_mutation",
              requestDigest,
              targetRef,
            })
            if (!admitted.fresh && admitted.receipt.state !== "admitted") {
              yield* targetAdmission.revalidate()
              if (admitted.receipt.state === "committed") return success(call.capability, call.rootID, targetAdmission.grantRevision, {
                title: "Remote Session delete already committed",
                output: `OFXP Session delete invocation ${mutationInvocationID} was already committed; no duplicate recursive delete was executed.`,
                metadata: { duplicate: true, receipt: admitted.receipt },
              })
              if (admitted.receipt.state === "cancelled") return failure("CANCELLED", `OFXP Session delete invocation ${mutationInvocationID} was already cancelled`, mutationInvocationID)
              if (admitted.receipt.state === "started") return failure("AMBIGUOUS_COMMIT", `OFXP Session delete invocation ${mutationInvocationID} crossed its recursive-delete boundary; reconcile before retrying`, mutationInvocationID)
              return failure("CONFLICT", `OFXP Session delete invocation ${mutationInvocationID} already settled as ${admitted.receipt.state}`, mutationInvocationID)
            }
            let started = false
            const beforeMutation = Effect.fnUntraced(function* () {
              const claimed = yield* invocations.claimStart({ invocationID: mutationInvocationID, targetRef })
              if (!claimed.fresh) return yield* new ExchangeError.AmbiguousCommit({
                detail: `OFXP Session delete invocation ${mutationInvocationID} crossed its recursive-delete boundary; reconcile before retrying`,
                targetRef,
              })
              started = true
            })
            const execution = yield* OfxpSessionControl.execute(deps, peer.peerID, controlInput, signal, beforeMutation).pipe(
              Effect.catch((error) => error instanceof ExchangeError.Cancelled
                ? started
                  ? Effect.fail(new ExchangeError.AmbiguousCommit({
                      detail: `OFXP Session delete invocation ${mutationInvocationID} was cancelled after recursive deletion may have begun; reconcile its receipt before retrying`,
                      targetRef,
                    }))
                  : invocations.settle({ invocationID: mutationInvocationID, state: "cancelled", targetRef }).pipe(
                      Effect.andThen(Effect.fail(error)),
                    )
                : Effect.fail(error)),
            )
            if (!started) return failure("INVALID_REQUEST", "session.delete did not cross its recursive-delete boundary", mutationInvocationID)
            const receipt = yield* invocations.settle({ invocationID: mutationInvocationID, state: "committed", targetRef })
            return success(call.capability, call.rootID, execution.grantRevision, {
              ...execution,
              metadata: { ...execution.metadata, receipt },
            })
          }
          case "session.background_subagents": {
            if (!call.rootID) return failure("ROOT_REQUIRED", "session.background_subagents requires one approved root", invocationID)
            const args = yield* Effect.try({
              try: () => Schema.decodeUnknownSync(SessionTargetArgs)(call.args, { onExcessProperty: "error" }),
              catch: () => new ExchangeError.InvalidArgument({ detail: "OFXP session.background_subagents arguments are invalid" }),
            })
            const controlInput = { action: call.capability, rootID: call.rootID, ...args } as OfxpSessionControl.Input
            const deps = { peers, roots, inspection, control: sessionControl }
            const targetAdmission = yield* OfxpSessionControl.authorizeTarget(deps, peer.peerID, controlInput, signal)
            const targetRef = `session:${call.rootID}:${args.sessionID}:session.background_subagents`
            const requestDigest = ExchangeRequestDigest.sha256("ofxp:session-background-subagents:v1", {
              rootID: call.rootID,
              capability: call.capability,
              args,
            })
            const mutationInvocationID = call.context.invocationID
            const admitted = yield* invocations.admit({
              invocationID: mutationInvocationID,
              sourcePeerID: peer.peerID,
              operation: call.capability,
              commitClass: "non_idempotent_mutation",
              requestDigest,
              targetRef,
            })
            if (!admitted.fresh && admitted.receipt.state !== "admitted") {
              yield* targetAdmission.revalidate()
              if (admitted.receipt.state === "committed") return success(call.capability, call.rootID, targetAdmission.grantRevision, {
                title: "Remote subagent jobs already promoted",
                output: `OFXP invocation ${mutationInvocationID} was already committed; no duplicate promotion was executed.`,
                metadata: { duplicate: true, receipt: admitted.receipt },
              })
              if (admitted.receipt.state === "cancelled") return failure("CANCELLED", `OFXP invocation ${mutationInvocationID} was already cancelled`, mutationInvocationID)
              if (admitted.receipt.state === "started") return failure("AMBIGUOUS_COMMIT", `OFXP invocation ${mutationInvocationID} crossed its promotion boundary; reconcile before retrying`, mutationInvocationID)
              return failure("CONFLICT", `OFXP invocation ${mutationInvocationID} already settled as ${admitted.receipt.state}`, mutationInvocationID)
            }
            let started = false
            const beforeMutation = Effect.fnUntraced(function* () {
              const claimed = yield* invocations.claimStart({ invocationID: mutationInvocationID, targetRef })
              if (!claimed.fresh) return yield* new ExchangeError.AmbiguousCommit({
                detail: `OFXP invocation ${mutationInvocationID} crossed its promotion boundary; reconcile before retrying`,
                targetRef,
              })
              started = true
            })
            const execution = yield* OfxpSessionControl.execute(deps, peer.peerID, controlInput, signal, beforeMutation).pipe(
              Effect.catch((error) => error instanceof ExchangeError.Cancelled
                ? started
                  ? Effect.fail(new ExchangeError.AmbiguousCommit({
                      detail: `OFXP invocation ${mutationInvocationID} was cancelled after subagent promotion may have begun; reconcile its receipt before retrying`,
                      targetRef,
                    }))
                  : invocations.settle({ invocationID: mutationInvocationID, state: "cancelled", targetRef }).pipe(
                      Effect.andThen(Effect.fail(error)),
                    )
                : Effect.fail(error)),
            )
            const receipt = yield* invocations.settle({ invocationID: mutationInvocationID, state: "committed", targetRef })
            return success(call.capability, call.rootID, execution.grantRevision, {
              ...execution,
              metadata: { ...execution.metadata, ...(started ? {} : { noOp: true }), receipt },
            })
          }
          case "session.steer":
          case "session.send":
          case "session.turn": {
            if (!call.rootID) return failure("ROOT_REQUIRED", `${call.capability} requires one approved root`, invocationID)
            const args = yield* Effect.try({
              try: () => Schema.decodeUnknownSync(SessionPromptArgs)(call.args, { onExcessProperty: "error" }),
              catch: () => new ExchangeError.InvalidArgument({ detail: `OFXP ${call.capability} arguments are invalid` }),
            })
            const controlInput = { action: call.capability, rootID: call.rootID, ...args } as OfxpSessionControl.Input
            const deps = { peers, roots, inspection, control: sessionControl }
            const targetAdmission = yield* OfxpSessionControl.authorizeTarget(deps, peer.peerID, controlInput, signal)
            const targetRef = `session:${call.rootID}:${args.sessionID}:${call.capability}`
            const requestDigest = ExchangeRequestDigest.sha256("ofxp:session-prompt:v1", {
              rootID: call.rootID,
              capability: call.capability,
              args,
            })
            const mutationInvocationID = call.context.invocationID
            const admitted = yield* invocations.admit({
              invocationID: mutationInvocationID,
              sourcePeerID: peer.peerID,
              operation: call.capability,
              commitClass: "non_idempotent_mutation",
              requestDigest,
              targetRef,
            })
            if (!admitted.fresh && admitted.receipt.state !== "admitted") {
              yield* targetAdmission.revalidate()
              if (admitted.receipt.state === "committed") return success(call.capability, call.rootID, targetAdmission.grantRevision, {
                title: `Remote Session ${call.capability.slice("session.".length)} already committed`,
                output: `OFXP Session invocation ${mutationInvocationID} was already committed; no duplicate prompt was admitted.`,
                metadata: { duplicate: true, receipt: admitted.receipt },
              })
              if (admitted.receipt.state === "cancelled") return failure("CANCELLED", `OFXP Session invocation ${mutationInvocationID} was already cancelled`, mutationInvocationID)
              if (admitted.receipt.state === "started") return failure("AMBIGUOUS_COMMIT", `OFXP Session invocation ${mutationInvocationID} crossed its prompt boundary; reconcile before retrying`, mutationInvocationID)
              return failure("CONFLICT", `OFXP Session invocation ${mutationInvocationID} already settled as ${admitted.receipt.state}`, mutationInvocationID)
            }
            let started = false
            const beforeMutation = Effect.fnUntraced(function* () {
              const claimed = yield* invocations.claimStart({ invocationID: mutationInvocationID, targetRef })
              if (!claimed.fresh) return yield* new ExchangeError.AmbiguousCommit({ detail: `OFXP Session invocation ${mutationInvocationID} crossed its prompt boundary; reconcile before retrying`, targetRef })
              started = true
            })
            const execution = yield* OfxpSessionControl.execute(deps, peer.peerID, controlInput, signal, beforeMutation).pipe(
              Effect.catch((error) => error instanceof ExchangeError.Cancelled
                ? started
                  ? Effect.fail(new ExchangeError.AmbiguousCommit({
                      detail: `OFXP Session invocation ${mutationInvocationID} was cancelled after prompt admission may have begun; reconcile its receipt before retrying`,
                      targetRef,
                    }))
                  : invocations.settle({ invocationID: mutationInvocationID, state: "cancelled", targetRef }).pipe(
                      Effect.andThen(Effect.fail(error)),
                    )
                : Effect.fail(error)),
            )
            if (!started) return failure("INVALID_REQUEST", `${call.capability} did not cross its prompt boundary`, mutationInvocationID)
            const receipt = yield* invocations.settle({ invocationID: mutationInvocationID, state: "committed", targetRef })
            return success(call.capability, call.rootID, execution.grantRevision, {
              ...execution,
              metadata: { ...execution.metadata, receipt },
            })
          }
          case "session.select": {
            if (!call.rootID) return failure("ROOT_REQUIRED", `${call.capability} requires one approved root`, invocationID)
            const args = yield* Effect.try({
              try: () => Schema.decodeUnknownSync(SessionSelectionArgs)(call.args, { onExcessProperty: "error" }),
              catch: () => new ExchangeError.InvalidArgument({ detail: "OFXP session.select arguments are invalid" }),
            })
            const controlInput = { action: call.capability, rootID: call.rootID, ...args } as OfxpSessionControl.Input
            const deps = { peers, roots, inspection, control: sessionControl }
            const targetAdmission = yield* OfxpSessionControl.authorizeTarget(deps, peer.peerID, controlInput, signal)
            const targetRef = `session:${call.rootID}:${args.sessionID}:session.select`
            const requestDigest = ExchangeRequestDigest.sha256("ofxp:session-selection:v1", {
              rootID: call.rootID,
              capability: call.capability,
              args,
            })
            const mutationInvocationID = call.context.invocationID
            const admitted = yield* invocations.admit({
              invocationID: mutationInvocationID,
              sourcePeerID: peer.peerID,
              operation: call.capability,
              commitClass: "non_idempotent_mutation",
              requestDigest,
              targetRef,
            })
            if (!admitted.fresh && admitted.receipt.state !== "admitted") {
              yield* targetAdmission.revalidate()
              if (admitted.receipt.state === "committed") return success(call.capability, call.rootID, targetAdmission.grantRevision, {
                title: "Remote Session selection already committed",
                output: `OFXP Session invocation ${mutationInvocationID} was already committed; no duplicate model selection was applied.`,
                metadata: { duplicate: true, receipt: admitted.receipt },
              })
              if (admitted.receipt.state === "cancelled") return failure("CANCELLED", `OFXP Session invocation ${mutationInvocationID} was already cancelled`, mutationInvocationID)
              if (admitted.receipt.state === "started") return failure("AMBIGUOUS_COMMIT", `OFXP Session invocation ${mutationInvocationID} crossed its model-selection boundary; reconcile before retrying`, mutationInvocationID)
              return failure("CONFLICT", `OFXP Session invocation ${mutationInvocationID} already settled as ${admitted.receipt.state}`, mutationInvocationID)
            }
            let started = false
            const beforeMutation = Effect.fnUntraced(function* () {
              const claimed = yield* invocations.claimStart({ invocationID: mutationInvocationID, targetRef })
              if (!claimed.fresh) return yield* new ExchangeError.AmbiguousCommit({
                detail: `OFXP Session invocation ${mutationInvocationID} crossed its model-selection boundary; reconcile before retrying`,
                targetRef,
              })
              started = true
            })
            const execution = yield* OfxpSessionControl.execute(deps, peer.peerID, controlInput, signal, beforeMutation).pipe(
              Effect.catch((error) => error instanceof ExchangeError.Cancelled
                ? started
                  ? Effect.fail(new ExchangeError.AmbiguousCommit({
                      detail: `OFXP Session invocation ${mutationInvocationID} was cancelled after model selection may have begun; reconcile its receipt before retrying`,
                      targetRef,
                    }))
                  : invocations.settle({ invocationID: mutationInvocationID, state: "cancelled", targetRef }).pipe(
                      Effect.andThen(Effect.fail(error)),
                    )
                : Effect.fail(error)),
            )
            if (!started) return failure("INVALID_REQUEST", "session.select did not cross its selection boundary", mutationInvocationID)
            const receipt = yield* invocations.settle({ invocationID: mutationInvocationID, state: "committed", targetRef })
            return success(call.capability, call.rootID, execution.grantRevision, {
              ...execution,
              metadata: { ...execution.metadata, receipt },
            })
          }
          case "session.todo.get":
          case "session.goal.status": {
            if (!call.rootID) return failure("ROOT_REQUIRED", `${call.capability} requires one approved root`, invocationID)
            const args = yield* Effect.try({
              try: () => Schema.decodeUnknownSync(SessionTargetArgs)(call.args, { onExcessProperty: "error" }),
              catch: () => new ExchangeError.InvalidArgument({ detail: `OFXP ${call.capability} arguments are invalid` }),
            })
            const controlInput = { action: call.capability, rootID: call.rootID, ...args } as OfxpSessionControl.Input
            const execution = yield* OfxpSessionControl.execute(
              { peers, roots, inspection, control: sessionControl },
              peer.peerID,
              controlInput,
              signal,
            )
            return success(call.capability, call.rootID, execution.grantRevision, execution)
          }
          case "session.checkpoint": {
            if (!call.rootID) return failure("ROOT_REQUIRED", "session.checkpoint requires one approved root", invocationID)
            const args = yield* Effect.try({
              try: () => Schema.decodeUnknownSync(SessionCheckpointArgs)(call.args, { onExcessProperty: "error" }),
              catch: () => new ExchangeError.InvalidArgument({ detail: "OFXP session.checkpoint arguments are invalid" }),
            })
            const { sessionID, ...checkpoint } = args
            const controlInput = {
              action: call.capability,
              rootID: call.rootID,
              sessionID,
              checkpoint,
            } as OfxpSessionControl.Input
            const execution = yield* OfxpSessionControl.execute(
              { peers, roots, inspection, control: sessionControl },
              peer.peerID,
              controlInput,
              signal,
            )
            return success(call.capability, call.rootID, execution.grantRevision, execution)
          }
          case "session.todo.set": {
            if (!call.rootID) return failure("ROOT_REQUIRED", "session.todo.set requires one approved root", invocationID)
            const args = yield* Effect.try({
              try: () => Schema.decodeUnknownSync(SessionTodoSetArgs)(call.args, { onExcessProperty: "error" }),
              catch: () => new ExchangeError.InvalidArgument({ detail: "OFXP session.todo.set arguments are invalid" }),
            })
            const controlInput = { action: call.capability, rootID: call.rootID, ...args } as OfxpSessionControl.Input
            const deps = { peers, roots, inspection, control: sessionControl }
            const targetAdmission = yield* OfxpSessionControl.authorizeTarget(deps, peer.peerID, controlInput, signal)
            const targetRef = `session:${call.rootID}:${args.sessionID}:session.todo.set`
            const requestDigest = ExchangeRequestDigest.sha256("ofxp:session-todo:v1", {
              rootID: call.rootID,
              capability: call.capability,
              args,
            })
            const mutationInvocationID = call.context.invocationID
            const admitted = yield* invocations.admit({
              invocationID: mutationInvocationID,
              sourcePeerID: peer.peerID,
              operation: call.capability,
              commitClass: "non_idempotent_mutation",
              requestDigest,
              targetRef,
            })
            if (!admitted.fresh && admitted.receipt.state !== "admitted") {
              yield* targetAdmission.revalidate()
              if (admitted.receipt.state === "committed") return success(call.capability, call.rootID, targetAdmission.grantRevision, {
                title: "Remote Session todos already updated",
                output: `OFXP Session todo invocation ${mutationInvocationID} was already committed; no duplicate update was applied.`,
                metadata: { duplicate: true, receipt: admitted.receipt },
              })
              if (admitted.receipt.state === "cancelled") return failure("CANCELLED", `OFXP Session todo invocation ${mutationInvocationID} was already cancelled`, mutationInvocationID)
              if (admitted.receipt.state === "started") return failure("AMBIGUOUS_COMMIT", `OFXP Session todo invocation ${mutationInvocationID} crossed its update boundary; reconcile before retrying`, mutationInvocationID)
              return failure("CONFLICT", `OFXP Session todo invocation ${mutationInvocationID} already settled as ${admitted.receipt.state}`, mutationInvocationID)
            }
            let started = false
            const beforeMutation = Effect.fnUntraced(function* () {
              const claimed = yield* invocations.claimStart({ invocationID: mutationInvocationID, targetRef })
              if (!claimed.fresh) return yield* new ExchangeError.AmbiguousCommit({
                detail: `OFXP Session todo invocation ${mutationInvocationID} crossed its update boundary; reconcile before retrying`,
                targetRef,
              })
              started = true
            })
            const execution = yield* OfxpSessionControl.execute(deps, peer.peerID, controlInput, signal, beforeMutation).pipe(
              Effect.catch((error) => error instanceof ExchangeError.Cancelled
                ? started
                  ? Effect.fail(new ExchangeError.AmbiguousCommit({
                      detail: `OFXP Session todo invocation ${mutationInvocationID} was cancelled after update may have begun; reconcile its receipt before retrying`,
                      targetRef,
                    }))
                  : invocations.settle({ invocationID: mutationInvocationID, state: "cancelled", targetRef }).pipe(
                      Effect.andThen(Effect.fail(error)),
                    )
                : Effect.fail(error)),
            )
            if (!started) return failure("INVALID_REQUEST", "session.todo.set did not cross its update boundary", mutationInvocationID)
            const receipt = yield* invocations.settle({ invocationID: mutationInvocationID, state: "committed", targetRef })
            return success(call.capability, call.rootID, execution.grantRevision, {
              ...execution,
              metadata: { ...execution.metadata, receipt },
            })
          }
          case "code": {
            const decoded = yield* Effect.try({
              try: () => Schema.decodeUnknownSync(ExternalCode.Parameters)(call.args, { onExcessProperty: "error" }),
              catch: () => new ExchangeError.InvalidArgument({ detail: "OFXP Code arguments are invalid" }),
            })
            const params = yield* Effect.try({
              try: () => ExternalCode.validate(decoded),
              catch: (cause) =>
                cause instanceof ExternalCode.InvalidRequest
                  ? new ExchangeError.InvalidArgument({ detail: cause.detail })
                  : new ExchangeError.InvalidArgument({ detail: "OFXP Code arguments are invalid" }),
            })
            const codeAdmission = yield* peers.authorize({ peerID: peer.peerID, capability: "code" })
            const access = yield* peers.access(peer.peerID)

            let parentReceipt: Ofxp.InvocationReceipt | undefined
            if (params.action === "run") {
              const requestDigest = ExchangeRequestDigest.sha256("ofxp:code:v1", {
                rootID: call.rootID ?? null,
                params,
              })
              const admitted = yield* invocations.admit({
                invocationID: call.context.invocationID,
                sourcePeerID: peer.peerID,
                operation: "code.run",
                commitClass: "non_idempotent_mutation",
                requestDigest,
                targetRef: call.rootID ? `code:${call.rootID}` : "code:global",
              })
              if (!admitted.fresh && admitted.receipt.state !== "admitted") {
                if (admitted.receipt.state === "cancelled") {
                  return failure("CANCELLED", `OFXP Code invocation ${admitted.receipt.invocationID} was already cancelled`, admitted.receipt.invocationID)
                }
                if (admitted.receipt.state === "started") {
                  return failure("AMBIGUOUS_COMMIT", `OFXP Code invocation ${admitted.receipt.invocationID} already crossed its execution boundary; do not rerun it blindly`, admitted.receipt.invocationID)
                }
                return failure("CONFLICT", `OFXP Code invocation ${admitted.receipt.invocationID} already settled as ${admitted.receipt.state}; use a new invocation ID`, admitted.receipt.invocationID)
              }
              const claimed = yield* invocations.claimStart({
                invocationID: call.context.invocationID,
                targetRef: call.rootID ? `code:${call.rootID}` : "code:global",
              })
              if (!claimed.fresh) {
                return failure(
                  "AMBIGUOUS_COMMIT",
                  `OFXP Code invocation ${claimed.receipt.invocationID} already crossed its execution boundary; do not rerun it blindly`,
                  claimed.receipt.invocationID,
                )
              }
              parentReceipt = claimed.receipt
            }

            let ambiguousChild: Ofxp.ErrorEnvelope | undefined
            let mutatingLeafStarted = false
            const executeExternal = ExternalCode.execute(params, {
              list: () =>
                Effect.succeed(
                  definitions
                    .filter((item) => item.id !== "code" && discoverable(access.grant, item))
                    .map((item) => ({ ref: item.id, description: item.description })),
                ),
              describe: (ref) =>
                Effect.gen(function* () {
                  const item = definitionByID.get(ref as Ofxp.CapabilityID)
                  if (!item || item.id === "code" || !discoverable(access.grant, item)) {
                    return yield* new ExchangeError.NotFound({ detail: `OFXP capability is not available to Code: ${ref}` })
                  }
                  const descriptor = descriptorOf(item, descriptors)
                  return { ref: item.id, description: item.description, inputSchema: descriptor.inputSchema }
                }),
              call: (ref, args) =>
                Effect.gen(function* () {
                  if (call.context.hopCount >= 16) {
                    return yield* new ExchangeError.InvalidArgument({ detail: "OFXP Code nested invocation depth exceeded." })
                  }
                  const item = definitionByID.get(ref as Ofxp.CapabilityID)
                  if (!item || item.id === "code" || !discoverable(access.grant, item)) {
                    return yield* new ExchangeError.NotFound({ detail: `OFXP capability is not callable from Code: ${ref}` })
                  }
                  if (item.mutation !== "none") mutatingLeafStarted = true
                  const descriptor = descriptorOf(item, descriptors)
                  const child: Ofxp.CapabilityCall = {
                    context: {
                      ...call.context,
                      invocationID: Ofxp.InvocationID.create(),
                      parentInvocationID: call.context.invocationID,
                      plane: planeOf(item),
                      hopCount: call.context.hopCount + 1,
                    },
                    ...(call.rootID ? { rootID: call.rootID } : {}),
                    capability: item.id,
                    contract: descriptor.contract,
                    args,
                  }
                  const response = (yield* dispatch(peer, "capability.call", child, signal)) as Ofxp.CapabilityResponse
                  if (!response.ok) {
                    if (response.error.code === "AMBIGUOUS_COMMIT" && !ambiguousChild) {
                      ambiguousChild = response.error
                    }
                    return yield* Effect.fail(new Error(`${response.error.code}: ${response.error.message}`))
                  }
                  return {
                     value: item.id === "docker"
                       ? DockerTyped.codeValue({
                           metadata: response.result.metadata && typeof response.result.metadata === "object" && !Array.isArray(response.result.metadata)
                             ? response.result.metadata as Record<string, unknown> : {},
                           output: response.result.output,
                         })
                       : response.result.output,
                    ...(response.result.attachments?.length ? { attachments: response.result.attachments } : {}),
                  }
                }),
            }).pipe(
              Effect.mapError((error) =>
                error instanceof ExternalCode.InvalidRequest
                  ? new ExchangeError.InvalidArgument({ detail: error.detail })
                  : error,
              ),
            )
            const settleCancelled = () =>
              params.action === "run"
                ? invocations
                    .settle({
                      invocationID: call.context.invocationID,
                      state: "cancelled",
                      targetRef: call.rootID ? `code:${call.rootID}` : "code:global",
                    })
                    .pipe(Effect.catch(() => Effect.void), Effect.asVoid)
                : Effect.void
            if (signal?.aborted) {
              if (mutatingLeafStarted) {
                return yield* new ExchangeError.AmbiguousCommit({
                  detail: `OFXP Code invocation ${call.context.invocationID} was cancelled after a mutating leaf crossed its dispatch boundary`,
                  targetRef: call.rootID ? `code:${call.rootID}` : "code:global",
                })
              }
              yield* settleCancelled()
              return yield* new ExchangeError.Cancelled({
                detail: `OFXP Code invocation ${call.context.invocationID} was cancelled`,
              })
            }
            const cancellation = signal
              ? AppProcess.waitForAbort(signal).pipe(
                  Effect.mapError(
                    () =>
                      new ExchangeError.Cancelled({
                        detail: `OFXP Code invocation ${call.context.invocationID} was cancelled`,
                      }),
                  ),
                )
              : undefined
            const external = yield* (cancellation ? executeExternal.pipe(Effect.raceFirst(cancellation)) : executeExternal).pipe(
              Effect.mapError((error) =>
                error instanceof ExchangeError.Cancelled && mutatingLeafStarted
                  ? new ExchangeError.AmbiguousCommit({
                      detail: `OFXP Code invocation ${call.context.invocationID} was cancelled after a mutating leaf crossed its dispatch boundary`,
                      targetRef: call.rootID ? `code:${call.rootID}` : "code:global",
                    })
                  : error,
              ),
              Effect.tapError((error) =>
                error instanceof ExchangeError.Cancelled && !mutatingLeafStarted ? settleCancelled() : Effect.void,
              ),
            )
            if (ambiguousChild) {
              return failure(
                "AMBIGUOUS_COMMIT",
                ambiguousChild.message,
                call.context.invocationID,
              )
            }

            let settled = parentReceipt
            if (params.action === "run") {
              settled = yield* invocations.settle({
                invocationID: call.context.invocationID,
                state: external.ok ? "committed" : "failed",
                targetRef: call.rootID ? `code:${call.rootID}` : "code:global",
              })
            }
            const attachmentCount = external.action === "run" ? (external.attachments?.length ?? 0) : 0
            const projectedAttachments =
              external.action === "run" && attachmentCount > 0 ? external.attachments!.slice(0, 16) : undefined
            const outputPayload = external.action === "run" ? { ...external, attachments: undefined } : external
            const serialized = JSON.stringify(outputPayload)
            const outputTruncated = serialized.length > 128 * 1024
            const output = outputTruncated
              ? JSON.stringify({
                  action: external.action,
                  ok: external.ok,
                  truncated: true,
                  ...(external.action === "run" ? { sourceHash: external.sourceHash } : {}),
                  message: "Serialized Code result exceeded the OFXP 128 KiB result envelope and was omitted.",
                })
              : serialized
            return success("code", call.rootID, codeAdmission.grantRevision, {
              title: `Code ${params.action}`,
              output,
              ...(projectedAttachments?.length ? { attachments: projectedAttachments } : {}),
              metadata: {
                action: params.action,
                stateless: true,
                ...(settled ? { receipt: settled } : {}),
                ...(outputTruncated ? { outputTruncated: true } : {}),
                ...(attachmentCount > 16
                  ? { attachmentCount, attachmentsTruncated: attachmentCount - 16 }
                  : {}),
              },
            })
          }
          case "read":
            return yield* read(peer, call, signal)
          case "find":
            return yield* find(peer, call, signal)
          case "project":
            return yield* project(peer, call, signal)
          case "write":
            return yield* write(peer, call, signal)
          case "edit":
            return yield* editCapability(peer, call, signal)
          case "patch":
            return yield* patchCapability(peer, call, signal)
          case "web":
            return yield* webCapability(peer, call, signal)
          case "skill":
            return yield* skillCapability(peer, call, signal)
          case "symbols":
            return yield* symbolsCapability(peer, call, signal)
          case "lsp":
            return yield* lspCapability(peer, call, signal)
          case "git":
            return yield* gitCapability(peer, call, signal)
          case "browser":
            return yield* browserCapability(peer, call, signal)
          case "process":
            return yield* process(peer, call, signal)
          case "sympy":
            return yield* sympyCapability(peer, call, signal)
          case "typecheck":
            return yield* typecheckCapability(peer, call, signal)
          case "test":
            return yield* testCapability(peer, call, signal)
          case "archive":
            return yield* archiveCapability(peer, call, signal)
          case "download":
            return yield* downloadCapability(peer, call, signal)
          case "pdf":
            return yield* pdfCapability(peer, call, signal)
          case "json":
            return yield* jsonCapability(peer, call, signal)
          case "sqlite":
            return yield* sqliteCapability(peer, call, signal)
          case "docker": {
            const execution = yield* OfxpDockerCapability.execute({ peers, roots, runner: dockerRunner }, peer, call, signal)
            return success("docker", call.rootID, execution.grantRevision, execution)
          }
          case "memory":
            return yield* memoryCapability(peer, call, signal)
          case "refactor":
            return yield* refactorCapability(peer, call, signal)
        }
      }).pipe(Effect.catch((error) => Effect.succeed(errorResponse(error, invocationID))))
    })

    return Service.of({ dispatch })
  }),
)

export const makeNode = (sessionControlLayer: typeof OxpSessionControlV1.layer = OxpSessionControlV1.layer) => makeGlobalNode({
  service: Service,
  layer: Layer.provideMerge(layer, sessionControlLayer),
  deps: [
    OfxpPeer.node,
    Database.node,
    SessionInspection.node,
    OfxpInvocation.node,
    OfxpRoot.node,
    FSUtil.node,
    Ripgrep.node,
    Symbols.node,
    AppProcess.node,
    DockerProcess.node,
    BrowserHostBroker.node,
    OfxpProcessCapability.node,
    ExchangeGrounding.node,
    httpClient,
    RuntimeFlags.node,
  ],
})

export const node = makeNode()
