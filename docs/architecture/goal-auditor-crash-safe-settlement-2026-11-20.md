# Goal Auditor: crash-safe terminal verdict settlement (2026-11-20)

## Incident

The Belkin Goal Auditor child `ses_sa_goalauditor_1dae4fbb8e4e1f8f431bd7b7bc4f0f13` repeatedly inspected the same evidence while the parent Goal worker did not receive continuations. Read-only SQLite forensics in `openfork.db` established thousands of V2 auditor messages, repeated `audit_verdict` tool-success events, and far fewer committed `goal_event(type='audited')` events.

A terminal tool success is **not** a Goal settlement: a valid decision previously lived only in memory between the completion tool acknowledgement and `GoalAutomation.afterTurn`. Interrupting that interval allowed `deferAudit` to requeue a full model audit immediately, with a zero retry count and no runtime error. This left the same completed worker reservation in place without delivering the next continuation.

Independent observability failure: `SessionInspection.messages` inspected only V1 `message`/`part`, although protected special agents persist V2 `session_message` events. As a result, direct inspection incorrectly returned an empty child transcript.

## Implemented invariants

1. **Stage before acknowledgement.** The host captures the validated `audit_verdict` under the live audit lease in `goal_automation.staged_audit` *before* it acknowledges the terminal tool. It persists the complete typed verdict, Goal revision, model, stable attempt identity, source worker turn, original reservation and user-admission fence.
2. **Lease-scoped writes.** `stageAudit` updates only when `auditor_session_id`, `auditing_at`, focused Goal ID and parent Session all match. A stale auditor may never stage a newer owner's decision.
3. **Recover without provider calls.** Startup/interrupt recovery first checks for a staged decision. It reacquires a fresh lease for the same finished worker reservation, checks the semantic user fence, and retries Goal reconciliation. It does not regenerate an audit or rerun worker effects.
4. **Idempotent Goal reconciliation.** A stable `auditAttemptID` is stored on the `audited` event. Within the Goal transaction, reconciliation checks for an already committed attempt before applying criteria, evidence or incrementing `auditor_runs`. This covers interruption between Goal-event commit and continuation-reservation commit.
5. **Clear only on resolved handoff or supersession.** A new reserved continuation clears the staged verdict atomically with the updated automation cursor. An explicitly superseded or changed Goal never uses an old staged verdict.
6. **Bound abnormal retry frequency.** Unexpected audit-evaluation or settlement interruption records a failure cause and schedules durable exponential backoff. Restart-abandoned leases also enter a delayed recovery state. The completed worker reservation remains reserved for audit, not worker execution.
7. **V2-only inspection.** Direct messages for special-agent Sessions without legacy rows are paged from `session_message`, with bounded text projection and no raw reasoning disclosure.

## Verification

- New migration: `20261120082807_goal-staged-audit-recovery` adds `staged_audit` to the operational Goal cursor.
- Core Goal and auditor regression tests include accepted-verdict staging, abnormal retry escalation, replay after a previously committed `audited` event, cancellation isolation, and preservation of a completed worker's causal reservation.
- V2 session-inspection regression covers host-owned provenance, chronological pagination, and omission of reasoning from previews.
- The migration generator consistency check must report no schema drift.
- Changes are source-level until an OpenFork runtime built from this revision and its database migration have been activated. Do not mutate the live database or restart ongoing Session owners merely to force this fix into memory.

## Operational diagnosis after deployment

For an affected parent Session, inspect `goal_automation`: `audit_requested_at`, `audit_retry_count`, `runtime_error`, `reservation_id`, `reservation_owner`, `auditing_at`, and `staged_audit`. If a validated verdict was staged, recovery should reconcile it without another V2 auditor prompt. A settled `continue` must generate one new reservation, reset retry/error fields, and clear `staged_audit`. Verify `goal_event.audited` is unique for `auditAttemptID` and that the worker synthetic continuation is promoted once.

Any remaining failures should be triaged by the persisted `runtime_error` and the OXP/Core runtime logs instead of automatically rerunning expensive audits. SQLite writer contention, provider tool-schema drift, legitimate user supersession, and actual Goal blockers are different failure classes.
