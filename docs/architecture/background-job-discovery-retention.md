# Background job operational discovery and artifact retention

This document records the fork-owned contract implemented for V1 `background` discovery, lifecycle ownership, and shell artifact retention. It preserves intentional cross-session visibility while preventing unbounded historical discovery and unsafe global cleanup.

## Operational discovery

- Default list scope is the current project instance: `packages/opencode/src/tool/background.ts:327`.
- Default status is operational: active/queued jobs plus terminal jobs completed within 15 minutes: `packages/opencode/src/background/list.ts:108`.
- Active jobs sort first, then newest terminal jobs, with job id as a deterministic tie-break: `packages/opencode/src/background/list.ts:120`.
- Default page size is 20 rows, capped at 50: `packages/opencode/src/background/list.ts:4`.
- Text output is hard-bounded to 6 KiB and structured metadata to 12 KiB: `packages/opencode/src/background/list.ts:6`.
- Continuation uses an opaque cursor encoding the query fingerprint and offset or global artifact key: `packages/opencode/src/background/list.ts:202`.
- `scope:"session"` restricts discovery to the calling Session without changing management authority: `packages/opencode/src/background.ts:388`.
- `scope:"global"` is explicit, backward file-key pagination over disk-only artifacts; it cannot prove active liveness: `packages/opencode/src/tool/background.ts:333`.
- Disk-only unattached artifacts are reported as `unknown`, not `stale` or dead: `packages/opencode/src/background/list.ts:181`.
- Direct `status`, `read`, `wait`, `send`, and `kill` continue to resolve exact ids even when an id is omitted from a bounded list page.

## Ownership and lifecycle

- Production V1 status remains instance-scoped while sharing the Core registry engine: `packages/opencode/src/background/job.ts:18`.
- Shell delivery ownership, executing worker identity, and Task parent identity remain separate dimensions: `packages/opencode/src/background/list.ts:90`.
- Session-scoped discovery matches execution `sessionId`/`sessionID`, Task `parentSessionId`, or launch/notification `ownerSessionID`: `packages/opencode/src/background/list.ts:90`.
- Session deletion now also matches top-level shell `ownerSessionID` in addition to execution and parent ownership: `packages/opencode/src/session/session.ts:2201`.
- Core session-owned cancellation does not treat a shell-custom id equal to a Session id as ownership unless the job is session-backed: `packages/core/src/background-job.ts:111`.
- Live ShellJobs-only handles remain visible as running rather than being misclassified from disk metadata: `packages/opencode/src/tool/background.ts:159`.
- Unknown or foreign disk-only jobs cannot be killed based on missing local state: `packages/opencode/src/tool/background.ts:523`.
- Terminal disk-only artifacts can be inspected and return a no-op completed/error/cancelled kill response without claiming a new cancellation: `packages/opencode/src/tool/background.ts:523`.
- Background `listPage` supports bounded filtered summaries without duplicating terminal output bodies: `packages/core/src/background-job.ts:381`.

## Retention and artifact safety

- New and legacy shell artifacts share one path/validation owner: `packages/opencode/src/background/job-artifacts.ts:1`.
- Artifacts carry version, active/terminal state, terminal timestamp, exit code, launching session, process identity, and child PID: `packages/opencode/src/background/job-artifacts.ts:26`.
- Metadata is published atomically through sibling temporary files plus rename: `packages/opencode/src/background/job-artifacts.ts:427`.
- Cleanup scans only direct regular metadata files, rejects symlinks/directories/hardlinks, and bounds directory enumeration: `packages/opencode/src/background/job-artifacts.ts:577`.
- Cleanup uses per-job Flock leases with live-process protection and releases them promptly: `packages/opencode/src/background/job-artifacts.ts:410`.
- Only `formatVersion:1` terminal receipts older than their terminal timestamp are eligible for routine deletion; active and unknown/pre-lease legacy artifacts are preserved: `packages/opencode/src/background/job-artifacts.ts:658`.
- Deletion uses a `deleting` tombstone and removes the log before metadata, making interrupted cleanup resumable without recursive directory deletion: `packages/opencode/src/background/job-artifacts.ts:698`.
- Legacy seven-day readability for retained pairs remains the policy; the previous flat-only mtime sweep now calls the pair-aware nested/legacy owner: `packages/opencode/src/tool/truncate.ts:197`.

## Presentation and provider replay

- Tool metadata carries only the bounded selected rows: `packages/opencode/src/background/list.ts:282`.
- Provider-facing text is bounded independently from structured metadata: `packages/opencode/src/background/list.ts:282`.
- Direct status output clips command/description display fields while preserving full values for management operations: `packages/opencode/src/tool/background.ts:405`.
- UI renders at most one eight-row page at a time and never expands the whole retained array: `packages/session-ui/src/components/builtin-tools.tsx:889`.
- Provider replay uses recorded tool output, not metadata: `packages/opencode/src/session/message-v2.ts:745`.
- Legacy persisted result arrays are not rewritten; the UI caps legacy rows without claiming complete rendering: `packages/session-ui/src/components/builtin-tools.tsx:852`.

## Parity and compatibility

- The background tool remains a default builtin; only optional list pagination/filter fields were added: `packages/opencode/src/tool/background.ts:26`.
- External OXP/OFXP disposition is unchanged: background remains process-handle augmentation, while delegated model work remains worker delegation: `packages/opencode/src/exchange/tool-coverage.ts:57`.
- This slice does not claim new cross-surface executable parity gates beyond the focused native/UI/Core regression evidence below.

## Regression coverage

- Core bounded summaries, exact totals, terminal-output exclusion, worker session normalization, and shell/session-id collision protection: `packages/core/test/background-job.test.ts:295`.
- Operational projection, deterministic ordering, Unicode byte budgets, owner normalization, terminal/unknown separation, cursor validation, and source-key continuation: `packages/opencode/test/background/list.test.ts:1`.
- Nested/legacy atomicity, lease protection, foreign leases, duplicates, partial/malformed/oversize/symlink/hardlink cases, tombstone resumption, and terminal-age retention: `packages/opencode/test/background/job-artifacts.test.ts:109`.
- Operational/disk separation, bounded global continuation, unknown kill refusal, cross-session project discovery, session filtering, and direct terminal lifecycle: `packages/opencode/test/tool/background.test.ts:688`.
- Bounded UI pages and recorded-shape compatibility: `packages/session-ui/src/components/background-monitor-presentation.test.ts:26`.
- Focused type checks pass for all touched Core, opencode, session-ui, and UI files; full opencode/Core package checks still contain unrelated concurrent-worktree diagnostics outside these paths.

## Residual risks

- Generic in-memory terminal records remain retained beyond the 15-minute operational window; the list no longer surfaces them by default, but a bounded terminal-summary/TTL owner is still future work.
- Pre-lease foreign/unknown artifacts cannot be reclaimed safely and remain excluded from default discovery.
- Live cursors can shift under concurrent insert/settle; callers should restart the view for authoritative operational state.
- Two registry tests fail on unrelated OFXP coverage and swarm schema-size assertions in the concurrent worktree; they do not involve background list semantics.
