export * as ExternalToolCoverage from "./tool-coverage"

import type { Ofxp } from "@opencode-ai/schema/ofxp"

export type CoverageKind = "augmentation" | "supervision" | "delegation" | "parent-native" | "transport"
export type OfxpMode = "capability" | "semantic" | "alias" | "intrinsic" | "unsupported"
export type OfxpPlane = Ofxp.Plane | "intrinsic"

export interface OfxpEquivalent {
  readonly surface: string
  readonly mode: OfxpMode
  readonly plane: OfxpPlane
  readonly authorities: readonly Ofxp.CapabilityClass[]
}

/**
 * Canonical disposition of OpenFork's provider-facing native tools onto every
 * first-party external-agent transport.
 *
 * The native ToolRegistry remains the source of truth for which tools exist.
 * This table answers a different question: what is the semantically-correct
 * external equivalent?  It intentionally permits aliases and higher-order
 * supervision/delegation mappings where blindly invoking the native Tool.Def
 * would invent a backing Session or duplicate an owner.
 */
export interface Entry {
  readonly native: string
  readonly kind: CoverageKind
  readonly oxp?: string
  readonly ofxp: OfxpEquivalent
  readonly note: string
}

const eq = (
  surface: string,
  mode: OfxpMode,
  plane: OfxpPlane,
  authorities: readonly Ofxp.CapabilityClass[],
): OfxpEquivalent => Object.freeze({ surface, mode, plane, authorities: Object.freeze([...authorities]) })

const entries = [
  { native: "invalid", kind: "transport", ofxp: eq("protocol.validation", "intrinsic", "intrinsic", []), note: "Malformed calls are rejected by the transport/schema boundary before leaf execution." },
  { native: "question", kind: "parent-native", oxp: "openfork_request", ofxp: eq("request.question", "semantic", "supervision", ["requestSupervision"]), note: "Questions belong to an explicitly supervised target Session; OFXP never invents a Session merely to ask one." },
  { native: "bash", kind: "augmentation", oxp: "process", ofxp: eq("process", "alias", "augmentation", ["process"]), note: "The external process owner is the typed equivalent of the native bash/shell surface." },
  { native: "read", kind: "augmentation", oxp: "read", ofxp: eq("read", "capability", "augmentation", ["read"]), note: "Approved-root file inspection." },
  { native: "find", kind: "augmentation", oxp: "find", ofxp: eq("find", "capability", "augmentation", ["read"]), note: "Approved-root name/content discovery." },
  { native: "edit", kind: "augmentation", oxp: "edit", ofxp: eq("edit", "capability", "augmentation", ["write"]), note: "Stale-safe precision editing under explicit write authority." },
  { native: "write", kind: "augmentation", oxp: "write", ofxp: eq("write", "capability", "augmentation", ["write"]), note: "Atomic create/full-replace with commit-boundary protection." },
  { native: "task", kind: "delegation", oxp: "openfork_worker", ofxp: eq("worker", "semantic", "delegation", ["delegation"]), note: "Subagent work is explicit remote delegation, not a fabricated parent Session tool call." },
  { native: "task_feedback", kind: "parent-native", ofxp: eq("task.feedback", "unsupported", "intrinsic", []), note: "Reviewed native-Session exception: a report comes ONLY from a real Task-child Tool.Context and is addressed to its host-verified direct parent. OXP/OFXP principals have no authenticated Task-child caller context and cannot impersonate it or create Swarm membership. No external direct send/list export until an independently authorized Session-attached adapter is implemented and tested." },
  { native: "web", kind: "augmentation", oxp: "web", ofxp: eq("web", "capability", "augmentation", ["integrations"]), note: "Session-independent remote fetch/search integration." },
  { native: "todowrite", kind: "supervision", oxp: "openfork_session.todo", ofxp: eq("session.todo", "semantic", "supervision", ["sessionSupervision"]), note: "Todo state is Session-owned and mutates only an explicitly supervised Session." },
  { native: "skill", kind: "augmentation", oxp: "skill", ofxp: eq("skill", "capability", "augmentation", ["read"]), note: "Approved-root project skill discovery/loading." },
  { native: "archive", kind: "augmentation", oxp: "archive", ofxp: eq("archive", "capability", "augmentation", ["read", "write", "process"]), note: "Archive inspection/create/extract; stronger actions are gated at call time." },
  { native: "download", kind: "augmentation", oxp: "download", ofxp: eq("download", "capability", "augmentation", ["integrations", "write"]), note: "Public HTTP(S) artifact acquisition into approved roots, with independently gated network and write and commit verification." },
  { native: "pdf", kind: "augmentation", oxp: "pdf", ofxp: eq("pdf", "capability", "augmentation", ["read"]), note: "Read-only PDF inspect/outline/read/search through the same bounded parser, with approved root + read authorization for external callers." },
  { native: "json", kind: "augmentation", oxp: "json", ofxp: eq("json", "capability", "augmentation", ["read", "write"]), note: "Bounded JSON-family analysis and guarded commit operations." },
  { native: "background", kind: "augmentation", oxp: "process", ofxp: eq("process", "alias", "augmentation", ["process"]), note: "Background jobs are process handles/lifecycle; delegated model work uses worker delegation." },
  { native: "memory", kind: "augmentation", oxp: "memory", ofxp: eq("memory", "capability", "augmentation", ["read", "write"]), note: "Explicit-root project/workspace memory with action-specific authority." },
  { native: "dream", kind: "delegation", oxp: "openfork_worker", ofxp: eq("worker", "semantic", "delegation", ["delegation"]), note: "Detached read-only historical investigator. Native Dreamer is a host-owned special agent launched only through the lazy dream tool's special-agent entry point (shared Task BackgroundJob/child Session lifecycle); dreamer is not a generic subagent_type target, so authorized-worker delegation of dreamer now fails closed at the special-agent class fence. External surfaces must never synthesize a Tool.Context or inherit the local Session; a Dreamer-aware external dispatch remains unimplemented and unverified." },
  { native: "sqlite", kind: "augmentation", oxp: "sqlite", ofxp: eq("sqlite", "capability", "augmentation", ["read", "write"]), note: "Approved-root SQLite inspect/query/run/export with action-specific authority." },
  { native: "docker", kind: "augmentation", oxp: "docker", ofxp: eq("docker", "capability", "augmentation", ["read", "process"]), note: "Shared bounded Docker/Compose observation, diagnostics and single-container lifecycle preview. External execution requires approved-root read and process grants, with local context and Compose ownership checks; no mutation." },
  { native: "git", kind: "augmentation", oxp: "git", ofxp: eq("git", "capability", "augmentation", ["git"]), note: "Typed Git remains a dedicated authority domain and never falls through to shell." },
  { native: "github", kind: "parent-native", ofxp: eq("github.integration", "intrinsic", "intrinsic", []), note: "GitHub uses the native host's gh authentication and credential store. External principals must use their own GitHub integration rather than inheriting local credentials." },
  { native: "quota", kind: "parent-native", ofxp: eq("quota.account", "intrinsic", "intrinsic", []), note: "Provider-account quota is host-private account state. External principals must use their own provider/account integrations rather than inheriting the parent host's credentials." },
  { native: "usage", kind: "supervision", oxp: "usage", ofxp: eq("usage.analytics", "intrinsic", "intrinsic", []), note: "OXP projects durable context accounting only after resolving an explicitly supervised existing Session inside an approved root. Global cross-project analytics remain host-private; OFXP peers do not inherit local accounting." },
  { native: "models", kind: "augmentation", oxp: "models", ofxp: eq("models", "capability", "augmentation", ["read"]), note: "Shared bounded model query. Native sees configured providers and opt-in usage/quota; OXP/OFXP sees only public models.dev metadata and authorized Session usage, never host account quota." },
  { native: "checkpoint", kind: "supervision", oxp: "openfork_session.checkpoint", ofxp: eq("session.checkpoint", "semantic", "supervision", ["read", "write", "sessionSupervision"]), note: "Checkpoint/recovery state is Session/worktree-owned; restore also requires write authority." },
  { native: "goal", kind: "supervision", oxp: "openfork_session.goal", ofxp: eq("goal", "semantic", "supervision", ["automation", "sessionSupervision"]), note: "Goals are durable Session-owned automation. Explicit OXP supervisor resume is blocked-only, expectedRevision-CAS guarded, audited with external actor attribution, and starts work through a host-owned synthetic turn under live target-Session supervision; it does not assert human provenance or expand Goal scope." },
  { native: "scheduled_task", kind: "augmentation", oxp: "schedule", ofxp: eq("schedule", "capability", "augmentation", ["automation"]), note: "Durable scheduled automation is independently grantable and does not require a backing parent Session." },
  { native: "swarm", kind: "delegation", oxp: "openfork_swarm", ofxp: eq("swarm", "semantic", "delegation", ["delegation", "sessionSupervision"]), note: "Native Swarm is higher-order durable collaboration/delegation, not filesystem augmentation." },
  { native: "swarm_create", kind: "delegation", oxp: "openfork_swarm", ofxp: eq("swarm", "alias", "delegation", ["delegation", "sessionSupervision"]), note: "Direct creation-only facade over the same native Swarm owner; broad admin/read/recovery remains lazy." },
  { native: "swarm_member", kind: "supervision", oxp: "openfork_swarm", ofxp: eq("swarm", "alias", "supervision", ["sessionSupervision"]), note: "Session-derived worker collaboration (settle/send/inbox/shared state/publish) is the same Swarm owner observed through the caller's own binding. It never invents a Swarm or member identity for an external principal; remote peers use the swarm delegation surface instead." },
  { native: "session", kind: "supervision", oxp: "openfork_session", ofxp: eq("session", "semantic", "supervision", ["sessionSupervision"]), note: "Inspect/control explicitly authorized existing native Sessions. The session tool family covers list/search/get/status/messages/children plus read-only recovery actions context/recall/read (compaction-aware snapshot, scoped evidence recall with fidelity labels and cursors, bounded original-source read); recovery actions never mutate history." },
  { native: "typecheck", kind: "augmentation", oxp: "typecheck", ofxp: eq("typecheck", "capability", "augmentation", ["read", "process"]), note: "Explain is read-only; actual compiler/package checks execute processes and require process authority." },
  { native: "project", kind: "augmentation", oxp: "project", ofxp: eq("project", "capability", "augmentation", ["read"]), note: "Project metadata requires approved-root read authority; OXP toolchain probes share the native domain owner but independently require process authority." },
  { native: "symbols", kind: "augmentation", oxp: "symbols", ofxp: eq("symbols", "capability", "augmentation", ["read"]), note: "AST-aware symbol inspection under approved-root read authority." },
  { native: "test", kind: "augmentation", oxp: "test", ofxp: eq("test", "capability", "augmentation", ["read", "process"]), note: "Test listing is read-only; test execution runs project code and requires process authority plus non-replay receipt semantics." },
  { native: "tool", kind: "augmentation", oxp: "capability", ofxp: eq("capability", "intrinsic", "intrinsic", []), note: "Both external transports have their own stable lazy list/describe/call broker; the local broker is never nested." },
  { native: "refactor", kind: "augmentation", oxp: "refactor", ofxp: eq("refactor", "capability", "augmentation", ["read", "write", "process"]), note: "Approved-root stale-safe source refactoring; source probes require read, durable previews/applies require write, and the optional diagnostic gate requires process authority." },
  { native: "sympy", kind: "augmentation", oxp: "sympy", ofxp: eq("sympy", "capability", "augmentation", ["process"]), note: "Bounded symbolic-computation subprocess capability." },
  { native: "patch", kind: "augmentation", oxp: "patch", ofxp: eq("patch", "capability", "augmentation", ["write"]), note: "Canonical guarded multi-file patch capability." },
  { native: "apply_patch", kind: "augmentation", oxp: "patch", ofxp: eq("patch", "alias", "augmentation", ["write"]), note: "Provider-specific apply_patch spelling projects to the same patch owner." },
  { native: "clipboard", kind: "augmentation", oxp: "clipboard", ofxp: eq("clipboard", "unsupported", "intrinsic", []), note: "One lazy typed clipboard owner; OXP uses the progressive broker and requires an independently authenticated connector-to-desktop binding plus one-use action consent. A root/process/browser grant never authorizes clipboard access. OFXP and inbound MCP remain reviewed unsupported exceptions." },
  { native: "browser", kind: "augmentation", oxp: "browser", ofxp: eq("browser", "capability", "augmentation", ["browser"]), note: "Shared Desktop browser with external-principal isolation and explicit browser authority." },
  { native: "ofxp", kind: "augmentation", oxp: "ofxp", ofxp: eq("peer", "intrinsic", "intrinsic", []), note: "OFXP is the peer broker itself and is never recursively re-exported through a peer. OXP-only host setup is a separate, independently granted capability; confirmation, peer grants, roots and revocation remain operator-owned." },
  { native: "code", kind: "augmentation", oxp: "code", ofxp: eq("code", "capability", "augmentation", ["code"]), note: "Full five-action Code remains Session-owned on native/ACP; OXP/OFXP expose first-class stateless search/describe/run over the same confined engine, with every leaf retaining transport authority." },
  { native: "runtime_refresh", kind: "augmentation", oxp: "runtime.refresh", ofxp: eq("runtime.refresh", "intrinsic", "intrinsic", []), note: "Local exposure of the host-installed transactional runtime-refresh owner; the same owner is brokered over OXP as openfork runtime.refresh. Runtime-backend ownership stays with the host that runs it, so a remote peer never acquires it and there is no OFXP capability target." },
  { native: "lsp", kind: "augmentation", oxp: "lsp", ofxp: eq("lsp", "capability", "augmentation", ["read"]), note: "Approved-root LSP inspection." },
  { native: "plan_exit", kind: "parent-native", ofxp: eq("session.plan_exit", "semantic", "supervision", ["sessionSupervision"]), note: "Local plan mode belongs to its Session; remote control targets an explicitly supervised Session." },
] as const satisfies readonly Entry[]

export const ENTRIES: readonly Entry[] = entries
export const BY_NATIVE: ReadonlyMap<string, Entry> = new Map(entries.map((entry) => [entry.native, entry]))

export function assertNativeCovered(nativeToolIDs: readonly string[]) {
  const missing = [...new Set(nativeToolIDs)].filter((id) => !BY_NATIVE.has(id)).sort()
  if (missing.length > 0) {
    throw new Error(`External native-tool parity is incomplete. Add an explicit semantic disposition for: ${missing.join(", ")}`)
  }
}

export function ofxpCapabilityTargets() {
  return new Set(
    entries
      .filter((entry) => entry.ofxp.mode === "capability" || entry.ofxp.mode === "alias")
      .map((entry) => entry.ofxp.surface),
  )
}

export interface OfxpExecutionReport {
  readonly executableSurfaces: readonly string[]
  readonly pendingSurfaces: readonly string[]
  readonly unmappedExecutable: readonly string[]
  readonly nativeImplemented: readonly string[]
  readonly nativePending: readonly string[]
}

/**
 * Compare semantic parity against the real OFXP runtime catalog.
 *
 * This deliberately accepts the executable set from the OFXP dispatcher. The
 * parity ledger is not allowed to declare itself implemented.
 */
export function ofxpExecutionReport(executable: Iterable<string>): OfxpExecutionReport {
  const runtime = new Set(executable)
  const mappedCapabilitySurfaces = ofxpCapabilityTargets()
  const executableSurfaces = [...runtime].filter((surface) => mappedCapabilitySurfaces.has(surface)).sort()
  const pendingSurfaces = [...mappedCapabilitySurfaces].filter((surface) => !runtime.has(surface)).sort()
  const unmappedExecutable = [...runtime].filter((surface) => !mappedCapabilitySurfaces.has(surface)).sort()
  const nativeImplemented = entries
    .filter((entry) =>
      (entry.ofxp.mode === "capability" || entry.ofxp.mode === "alias") && runtime.has(entry.ofxp.surface),
    )
    .map((entry) => entry.native)
    .sort()
  const nativePending = entries
    .filter((entry) =>
      (entry.ofxp.mode === "capability" || entry.ofxp.mode === "alias") && !runtime.has(entry.ofxp.surface),
    )
    .map((entry) => entry.native)
    .sort()
  return Object.freeze({
    executableSurfaces: Object.freeze(executableSurfaces),
    pendingSurfaces: Object.freeze(pendingSurfaces),
    unmappedExecutable: Object.freeze(unmappedExecutable),
    nativeImplemented: Object.freeze(nativeImplemented),
    nativePending: Object.freeze(nativePending),
  })
}

