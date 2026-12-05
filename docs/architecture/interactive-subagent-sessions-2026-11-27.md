# First-class interactive subagent sessions — verified architecture and execution plan

Status: 2026-11-27. Investigation only; no production code was modified.
Scope: first-class human interaction with subagent sessions across the full lifecycle.

## Executive verdict

The requested feature is **already substantially implemented** in this checkout at `HEAD`; it is not a greenfield build. The remaining deliberate gap is that **ordinary `Task`-created children** remain human-unpromptable, while OXP/OFXP delegated workers are already first-class interactive participants. A safe implementation must extend the existing capability model, not enable a disabled composer.

The shared worktree is concurrently modified (~200 files) and the focused baseline has **10 pre-existing failures** in `prompt.test.ts`, including an internal contradiction regarding agent override that exists at `HEAD` itself. This plan therefore treats those files as owned by an in-flight campaign and specifies narrow, owner-level changes with explicit regression gates rather than replacing them.

## 1. Verified current-state execution path

Producer → consumer path (V1 production):

1. HTTP admission: `handlers/session.ts:524-541` → `requireInteractivePromptableSession` (`:137-154`) → `SessionPrompt.assertInteractiveUserPromptable`.
2. Ownership gate: `prompt.ts:2966-3043` `requirePromptable`. Special-agent, scheduled-task, delegated-worker, and child checks are distinct.
3. User turn materialization: `prompt.ts:3160-3255` `promptInternal` → `createUserMessage`, provenance stamped at the trusted seam (`:3257-3261`, public callers cannot choose provenance).
4. Durable inbox: `core/src/session/input.ts` and `core/src/session/projector.ts` project `PromptAdmitted`/`SyntheticAdmitted` into the `session_input` table (`core/src/session/sql.ts:561-611`). Five lanes: `user/steer`, `user/queue`, `host/steer`, `host/queue`, `automatic/queue`.
5. Provider-cycle boundary: `prompt.ts:4045-4089` promotes pending lanes with a sequence cutoff; `input.ts:1516-1547` CAS-promotes.
6. Single execution owner: `core/src/session/execution-owner.ts:940-1255` generation-fenced `BEGIN IMMEDIATE` acquire and `releaseIfDrained`.
7. Steering:
   - Safe-boundary (all providers): `host+steer` SessionInput lane via `SessionPrompt.steer` (`prompt.ts:5598-5759`), promoted at next provider boundary.
   - True mid-stream (Claude only): read-only projection of durable user messages into SDK `user` messages with `priority:"next"` (`llm/claude-steering.ts:1-14, 76-181`), text-only, same agent/model.
8. Completion: `SessionInput.complete` (`input.ts:950-978`, Core runner `runner/llm.ts:1232-1243`) records `completed_seq` for the exact input that ran.
9. Restart recovery: `core/src/session/recovery.ts:98-145` + `execution-owner.ts:229-394, 882-938`; unknown tool effects stay generation-fenced.

## 2. Session ownership and promptability classification

| Class | Ownership record | Promptable today | Required disposition |
|---|---|---|---|
| Ordinary root | no `parentID`, no producer key | yes | yes |
| OXP/OFXP delegated worker | `workerDelegation` metadata | yes, guarded | keep; immutable model/principal binding |
| Task child (`mode: foreground/background`) | `parentID`, no `workerDelegation` | **no** (`kind:"child"`) | enable with bounds (the remaining gap) |
| Supervisor child | `parentID` + mutable `taskDelegation` | **no** | enable with bounds; keep `taskDelegation` non-producer-owned |
| Goal worker root | focused Goal, root | yes | keep; human turn may reactivate a blocked Goal |
| Goal auditor / special agents | `specialAgent` metadata, child | **never** | hard gate |
| Scheduled task run root | scheduled metadata, root | yes | keep; malformed envelope fails closed |
| Swarm member root | root, SwarmV2 binding | yes | keep; host turns fenced by `expectedLatestUserSeq` |
| OXP/OFXP supervised session | grants + root | yes | keep; grants revalidated at commit/egress |

`humanInterjection` is a **derived capability**, not authority: `core/src/session/metadata-ownership.ts:231-234` → `opencode/src/session/session.ts:143`. The UI correctly consumes it (`app/src/pages/session/composer/human-interjection.ts:2-4`); there is no frontend-only gap.

## 3. Lifecycle and state transitions

- Running child: human message admitted into `user/steer`; existing generation drains it at next provider boundary; no second loop, no tool interruption.
- Completed child: same session id reused; a new user turn creates a new input row and a new execution generation. The old assistant result remains historical evidence; no retroactive mutation. (No result-revision primitive exists today — see §11.)
- Paused child: human admission unpauses via `resumeOnUserSubmission` (`prompt.ts:3243`), deliberately.
- Blocked child: a text message does **not** grant a pending permission/question; it is admitted conversationally and must not auto-answer a gate.
- Failed child: session and transcript retained; continuation reuses the id.
- Archived/deleted/special sessions: rejected with `HostOwnedSessionError`; UI offers "back to parent".

## 4. Sequence contracts

- **Active steering**: human prompt → `session.next.prompt.admitted` → `session_input(user/steer)` → running owner promotes at boundary → (Claude) mid-stream injection → `InputCompleted` → generation continues. No tool-call interruption.
- **Completed continuation**: prompt → new user turn in same session → new generation via `tryAcquire` → normal turn → result. Parent's consumed result unchanged.
- **Parent delivery**: foreground waits on `BackgroundJob` and reads the child tail; background injects one `TaskSummary` synthetic turn; supervisor receives coalesced `SessionIngress` wakes (`subagent-supervision.ts:598-620`, 150ms debounce).
- **Concurrency**: single durable owner CAS; admission row is the race arbiter at `releaseIfDrained`; duplicate user-turn IDs dedupe via `admitWithState`; stable message IDs required from clients.
- **Restart**: admitted-but-undelivered rows survive and are promoted on next activation; dead owners recovered only with negative tool-hazard proof.

## 5. Parent–child collaboration semantics

Conversation, orchestration, and execution are already separate planes sharing one Session aggregate. A child is simultaneously a conversation, an orchestration participant, and a delegation target. Human intervention must be discoverable to the parent without transcript injection. The existing supervisor coalescer is the correct owner for "material change" signals; a dedicated `worker_human_intervention` / `worker_revised_result` trigger can be added to `SupervisionTrigger` (`subagent-supervision.ts:93-103`) and mapped from a provenance-bearing admission event. **However**, `PromptAdmitted` currently carries only `PromptFields` (`schema/src/session-event.ts:103-108`) with no provenance, so the event cannot yet distinguish a human intervention from any other admission; adding provenance to that event is a prerequisite, not an afterthought.

## 6. Approach comparison

- **A. Enable disabled composer only** — rejected: backend still rejects `kind:"child"`; produces `HostOwnedSessionError`.
- **B. Delete `HostOwnedSessionError` child check / treat any `parentID` as promptable** — rejected: removes the auditor/special-agent/scheduled fences and can escalate permissions or fake Goal authority.
- **C. Reuse `workerDelegation` for all Task children** — rejected: flips `isProducerOwned`, excluding children from scheduled/swarm flows and changing host-admission contract broadly.
- **D. New narrow capability marker on eligible Task children + existing promptability/binding machinery** — recommended. Extends the proven delegated-worker seam without widening it.

## 7. Proposed authoritative implementation (approach D)

1. `core/src/session/metadata-ownership.ts`: add a narrow key (e.g. `taskChildPromptability`) with immutable, fail-closed parsing that records bound `agent`, `model`, `parentSessionID`, and a permission ceiling fingerprint; expose `isHumanControllableTaskChild`. Do **not** include it in `isProducerOwned`.
2. `opencode/src/session/subagent-delegation.ts`: attach the marker only for ordinary subagent children (`entry !== "special-agent"`), never for special-agent transcripts; preserve existing dirty work.
3. `opencode/src/session/prompt.ts`: in `requirePromptable`, accept `origin:"user"` when `isHumanControllableTaskChild` and bind the turn through a sibling of `bindDelegatedWorkerUserPrompt` that forbids `tools` overrides and revalidates agent/model/permission ceiling.
4. `opencode/src/session/session.ts`: derive `humanInterjection` from both delegated-worker and task-child capabilities (UI already consumes the boolean).
5. Provenance: add a user-owned source such as `ChildInterjection` to `schema/src/session-turn-provenance.ts` with `workerPrompt:true` and no `durableUserActionAuthorization` unless intentionally granted; extend `PromptFields`/`PromptAdmitted` with provenance so supervision can classify human intervention.
6. `opencode/src/session/subagent-supervision.ts`: add `worker_human_intervention` and `worker_revised_result` triggers, map them from the provenance-bearing admission event, add them to `MEANINGFUL_TRIGGERS`, and keep `trust:"untrusted-external-data"` and question/permission gating.
7. No new scheduler, queue, chat runtime, or frontend composer.

## 8. Security / provenance threat model

Hard gates that must remain: special-agent check (`prompt.ts:2982`), scheduled-origin parse/ref check (`:2995`, `:3189`), OXP delegation principal/source binding (`:3016`, `:3207`, `:5643`, `:5651`), V2 core child rejection (`core/src/session.ts:283`), public provenance chosen by seam (`prompt.ts:3257-3261`), metadata registry `forPublicCreate`/`replaceCallerOwned`/`forDerivedSession` (`metadata-ownership.ts:240-289`), Goal auditor read-only boundary (`goal-mode.md:97-135`).

Threats: metadata forgery, provenance spoofing, model/account takeover, permission escalation via agent switch, Goal-authorization impersonation via a bare user-owned source, auditor injection. Each is closed by immutable markers, seam-chosen provenance, and deterministic binding — never by natural-language intent classification.

## 9. Cross-surface parity

Native chat/worker and desktop/PWA/web share `SessionComposerRegion` and `createPromptSubmit`; one capability flag covers all three. OXP/OFXP/ACP/MCP/Code already reach `steer`/`send`/`turn` through their own grants; a new capability must not silently grant them new authority. TUI has a separate composer and is not in this composer's parity set. Tool-surface parity (`docs/architecture/tool-surface-parity.md`) applies only if a new tool/action is introduced; the recommended plan adds none.

## 10. Dependency-ordered implementation plan

1. Resolve the in-flight `prompt.test.ts` agent-override contradiction at `HEAD` (test expects rejection; `bindDelegatedWorkerUserPrompt` explicitly permits a different agent). Decide once, document rationale, fix the losing side.
2. Capability marker + classifier (core, pure, tested).
3. Delegation writes marker (narrow edit, preserve dirty work).
4. Promptability + binding (owner-level).
5. Provenance source + event field (schema; regenerate SDK if wire-visible).
6. Supervision triggers + coalesced parent wake.
7. Session capability projection (`humanInterjection`).
8. Tests (§11), then lint/typecheck.

## 11. Acceptance criteria and test contracts

Deterministic gates (must pass):
- human prompts a running eligible child → reaches same session at safe boundary, no second generation;
- human prompts a completed eligible child → same session id, preserved context;
- child finishes while input arrives → no lost/duplicate input (`releaseIfDrained` race);
- human + parent concurrent prompts → single owner, correct provenance, no duplicate turns;
- input during mutating tool → no interruption or duplicate side effect;
- foreground intervention → parent result reflects evolved objective (causal reference);
- background redirection → exactly one coalesced supervisor wake;
- idle parent revised result → durable discoverability, no automatic wake;
- partial failure → recoverable continuation;
- restart after admission → exact reconciliation, no duplicate;
- special-agent/scheduled/OXP-principal/permission-override attempts → `HostOwnedSessionError`;
- large swarm interventions → bounded wakes and reads.

Empirical gates (separately reported): task completion, instruction-delivery latency, first-attempt success, parent-awareness correctness, duplicate/lost work token overhead, unnecessary wakeups, recovery success. Compare parent-mediated vs direct workflow under identical models/tasks. Source-level tests do not certify deployed-host or model adoption.

## 12. Comparative reference: OpenChamber (openchamber/openchamber)

OpenChamber (fetched 2026-11-27 via GitHub API) independently converged on several of these patterns and adds one useful distinction:

- Its `SubagentsPanel` renders a **compact parent-side surface** of each child's current work, pending permission/questions, report, and original task — populated from live session stores and a global session list, never from transcript hydration. This validates this plan's parent-awareness/progressive-disclosure requirement and the `SessionIngress` coalescing owner.
- Its `OpenSubtaskButton` opens a child's chat in **`readOnly: true`** by default: delegated children are inspectable but not directly promptable. Their `leads.mdx` instead exposes an explicit **"Take over"** action that transfers a session to the human, and "Hand to a lead" transfers it back.
- The takeaway for OpenFork: an *explicit ownership transition* is a cleaner long-term UX than silently making every child promptable. The implementation in this plan deliberately keeps the capability narrow and immutable at creation time, which preserves the same property at the domain level: only children the Task runtime marked interactive accept human turns, and human/agent/model binding is checked deterministically. A future "take over" affordance can be added as a narrow metadata transition without changing the execution model.
- OpenChamber also confirms the "report arrives as a synthetic parent message, later work supersedes the earlier report" pattern, reinforcing the revised-result/result-revision gap noted in §5.

No OpenChamber code was copied; it is a product-level comparison only.

## 13. Verified state at time of writing

- Implemented at HEAD: delegated-worker human prompting, `steer` safe-boundary lane, Claude mid-stream steering, supervision coalescing, capability flag, UI consumption, draft persistence, permission/question routing to descendants.
- Deterministically verified here: `subagent-supervision.test.ts` 28/28 pass; focused combined run 224 pass / 14 skip / 10 fail (pre-existing, in hot files).
- Not verified here: live desktop end-to-end, installed runtime, model-level adoption, OX P/OFXP parity for any new action.
- No changes were made to source, tests, docs, or generated clients by this investigation.

## 14. 2026-11-28 implementation continuation: legacy Task children

Section 13 is the historical 2026-11-27 investigation checkpoint, **not** the
current implementation verdict. The initial follow-up implemented Task-child
prompt admission and marked **new** delegated children, but the migration-free
release left every previously persisted ordinary Task child without the marker.
The desktop composer was therefore still read-only for genuine older
`@general` and `@explore` Sessions, including
`ses_de12f3bfbffeW1gN5swLebivKc` and
`ses_de0ed9656ffe1LN5cYfMRI2UIx`.

**Policy:** direct human prompting is the default for authenticated ordinary
Task children, including `general`, `explore` and configured non-special
subagents, whether foreground, background or supervisor. A child retains its
own Session ID for active steering and after-completion continuation. Built-in
host-owned special agents (`dreamer`, `compaction`, `title`,
`prompt-revisor`, `summary`), Goal auditor transcripts, scheduled-origin
conflicts, OXP delegated-worker producer conflicts and malformed/forged child
metadata are not made promptable by the Task policy. A bare `parentID` is not
proof of a legitimate Task child. `hidden` is presentation, not the read-only
classification.

**Data recovery:** the additive, one-time migration
`20261128085600_legacy_task_child_promptability` stamps the same
`taskChild` marker on *unmarked* historical children only if a durable
parent-side Task tool part independently identifies the exact child ID,
parent ID, assigned agent, provider/model/account/variant, and both Sessions
share their project and directory. The source tool witness must be a Task
call, not prose or a different tool. Protected producer metadata is excluded
even when malformed; unknown or externally compacted evidence fails closed.
Existing metadata is preserved; already-marked children are unchanged.
The migration does not start/resume provider work, fabricate parent messages
or rewrite child transcripts.

**Runtime hardening:** `isHumanControllableTaskChildSession` checks the
persisted marker against the actual child parent/agent and rejects special
built-in agent IDs. `Session.get/list/children` UI projections and
`SessionPrompt.requirePromptable` share this predicate, preventing
client/backend disagreement or marker transplantation. The original
Task-child agent/model binding and prohibition on tool/permission overrides
remain intact.

**UI fixture fidelity:** the Playwright mock Session adapters now retain the
`humanInterjection` projection; previously the test mock dropped it for both
current and legacy protocol routes, reproducing a false read-only state even
when its fixture supplied the capability. The browser regression verifies an
editable `@explore` child composer, and a distinct protected child still shows
the read-only warning.

**Verification:** Core recovery/metadata tests 19 pass (105 assertions);
native direct prompt regression 1 pass (20 assertions); Core and native
OpenCode TypeScript pass; canonical migration check passes; focused Chromium
UI parity 2 pass. These are source/tests/browser-mock guarantees.
Running tests against a live installed desktop, interrupt/restart races on
real provider turns, and verifying actual model adoption/parent notification
remain distinct empirical gates. The active user Session database was
read-only throughout investigation; repo changes were not published,
committed, installed or deployed in this continuation checkpoint.

**Terminal parity follow-up:** the OpenTUI session page also had a legacy
unconditional `parentID` gate that removed the prompt editor for *all*
subagents. It now consults the same server-projected `humanInterjection`
capability. Prompt submission to an interactive child stays in that exact
Session, uses the child's agent, and intentionally omits the unrelated
TUI-local primary agent/model/variant so the backend applies the authenticated
Task-child model and account route. Shell/command shortcuts cannot bypass the
ordinary Task-child prompt binding. A child's own pending permission/question
may temporarily replace its editor; other siblings' requests are not grafted
onto the current child. Protected children remain read-only with their
navigation footer. Focused TUI tests: 4 pass (17 assertions), TUI TypeScript
passes. This does not substitute for a real TUI interaction using a live
model provider.

**Final source/packaging checkpoint (2026-11-28):** all 7 Chromium
child-navigation tests pass after expanding the ordinary `@explore` case to
click Send and inspect the outbound exact-child/agent/text request. The app
E2E TypeScript and canonical migration drift checks also pass. The
non-installing Windows Dev NSIS build completed with source-stability, tunnel
package and external Node sidecar staging verification:
`W:\Dev\OpenForkBuilds\installers\1e72f459aea58c92d349\OpenFork-Dev-win-x64-1e72f459aea58c92d349.exe`,
SHA-256 `8c1325553cddd07d818bd4f6d3a970719d1fa7ff30ad3ba32fcb6f7b8754a5bc`.
The runtime-sidecar gate was not exercised because no trusted Node executable
was configured. Neither installed-client verification nor live provider
adoption is claimed, and the active user database was not mutated.
