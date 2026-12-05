# Pasted-context handoff — AX audit and implementation

**Date:** 2026-11-19. **Scope:** native V1 user uploads, large pasted Markdown, Session attachment recovery, initial/staged Swarm tasks, OXP boundary. **Method:** repository AX skill v1.1.0, source inspection and dispatcher-backed tests. This is not a live model A/B study or proof that a deployed OXP host was refreshed.

## Human intent and agent trajectory

A user supplies original mission content to a Session. Some composer paths turn long pasted or dropped content into a `pasted-*.md` attachment rather than a workspace file. A design coordinator audits requirements, then stages implement/review/polish/integration/QA tasks. Crucially, a later agent using the **same Session** must be able to reopen any original uploaded attachment **on demand after compaction**. This does NOT mean automatically copying uploaded files into future context. Independently, a worker in another Session needs explicit authorization and original user evidence, not a lossy coordinator summary or invented filesystem path.

1. **Ingestion:** trusted Session admission registers a user-origin inline data attachment in the durable content-addressed owner, retaining its symbolic `upload-N` handle. `text/markdown` is eligible in the bounded policy, alongside the existing types.
2. **Discovery:** the triggering turn includes a compact manifest; after turn loss/compaction, native `session(action="attachments", cursor?, limit?)` pages the exact calling Session's upload index without transcript hydration or blob egress. The list returns handles, MIME, size, eligibility and provenance metadata, not bytes, paths, storage IDs or capabilities.
2a. **Same-Session original-content retrieval (explicit):** `session(action="attachment.read", handle="upload-N", cursor?, maxBytes?)` reopens one authorized original user upload when the agent requests it. No context reinjection at compaction time. Text uses paginated original UTF-8 bytes and cursor/offset/hash metadata; a SQL base64-substring reads only the requested byte window, never a multi-MiB JS blob. UTF-8 character boundaries are preserved. Images/PDFs are returned as native tool media attachments rather than raw base64 text. Every read and media egress is checked against the **actual calling Session** and live tombstone. This action does not create grants, access ancestor/sibling uploads, or change the provider's effective context except through the explicit requested result.
3. **Selection:** `swarm_create` and native `swarm(action="task.batch")` accept `tasks[].attachments` as explicit handles. Do not automatically copy all prior uploads into all descendants; this would multiply tokens, leak irrelevant context, and eliminate user/control intent.
4. **Admission:** only the recorded native coordinator Session supplies the source principal. The batch owner rejects forged reserved metadata, missing/revoked or foreign handles, unsupported MIME, and over-budget sets **before new task creation**. Independent siblings remain admitted with per-item receipts. Stable task keys make same-intent retries idempotent.
5. **Execution:** the trusted task assignment owner rechecks the actual coordinator, source handle and byte policy and binds an idempotent attachment grant to the exact TaskRun/member Session. Because V1 provider-message lowering **omits text/plain file parts** and arbitrary Markdown media may be unsupported, selected UTF-8 `text/plain`/`text/markdown` bytes are instead inlined as explicitly fenced source text in the host-owned synthetic assignment; selected image/PDF bytes remain file parts. There is no implied filesystem path. Text is bounded to 256 KiB per file and 512 KiB total per staged assignment; larger documents fail visibly rather than disappear or silently exhaust context.
6. **Recovery:** a failed selected handle produces an actionable receipt; a revoked grant blocks later resolution. Retry only a failed task key after fixing its selection (a changed intent for a committed key is deliberately a conflict); inspect durable task state on unknown outcomes.

## AX-16 findings

| Axis | Applied behavior and evidence | Remaining measurement |
| --- | --- | --- |
| Discovery / selection | Prompt manifest now names both explicit same-Session content reopening and separate task/swarm handoff; Session index recovers earlier handles | Unguided small-model tool selection |
| Arguments | `tasks[].attachments` is explicit; fake `metadata.attachments` rejected | Provider-visible schema comprehension |
| Context economics | List is metadata only; same-Session text egress is explicitly requested and paginated (8 KiB default, 16 KiB max) | Actual provider tokens/latency |
| Execution predictability | Exact source coordinator; prevalidation before task creation; text in model-visible source text, not unsupported media | Live model comprehension and context pressure |
| Observable state | Item-level `created/satisfied/failed`, durable task metadata | Provider inclusion status in coordinator UX |
| Errors and recovery | Missing/revoked handle reports reason; caller can page index | Operator remediation from an actual failed run |
| Partial progress | Invalid task does not abort valid independent siblings | Mixed revocation/timeout chaos trajectory |
| Replay/idempotence | Stable key replay, matching metadata, grants keyed to run/handle | Crash during grant/host admission |
| Verification | Unit and real native/OXP dispatcher tests, same owner | End-to-end worker sees complete mission bytes |
| Continuity | Durable uploads survive ordinary compaction; after checkpoint, the same Session can explicitly read original source content | Restart/resume/provider-switch evaluation |
| Delegation | Run-scoped grants, no general ancestor/sibling read | Nested delegated worker explicit re-grant tests |
| Authorization | No Session spoofing, no foreign index, OXP external principal isolated | Formal all-surface negative certification |
| Task economics | No redundant prompt copy or filesystem staging | Time/tokens/cost baseline vs candidate |
| Version evolution | Additive native actions/schema guidance; OXP boundary documented | New packaged binary and host handshake |
| Diagnostics | Typed per-task receipts; missing upload not silently ignored | Structured inclusion/egress telemetry |

## Surfaces and authority

| Surface | Status |
| --- | --- |
| Normal native V1 Session / lazy `swarm` / `swarm_create` | Implemented and dispatcher tested; only own eligible user uploads |
| Core content/grant owner | Implemented, bounded and tested |
| Native `session` attachment index | Implemented and dispatcher tested; current Session only, not cross-Session search |
| Native `session(action="attachment.read")` | Explicit same-Session text-page or image/PDF media reopen; durable Core owner, same-Session/revocation and real tool-dispatch tests; no automatic carryover |
| OXP connector-owned Swarm | Tested **intentional exception**: its external coordinator has no native source Session; handles fail with a receipt rather than impersonating a user |
| Native Code Mode / lazy capability registry | Tested on the real registered `native:session` semantic dispatcher for attachment index and explicit original-text retrieval |
| ACP / OFXP / inbound MCP | Source may share the same native Session gateway only where genuinely supported; distinct media/transport certification NOT established |
| Deployed host / provider | Source checkout updated; no claimed runtime reload, real-model inclusion or model comprehension |

## Reproducible checks

- From `packages/core`: `bun test test/session-attachment.test.ts` — storage, revocation, index, grant, MIME and bounds tests.
- From `packages/opencode`: `bun test test/swarm/command.test.ts test/tool/swarm.test.ts test/oxp/swarm.test.ts test/tool/session-context-recovery.test.ts` — shared owner, real native lazy dispatcher, OXP exception and native index.
- From `packages/opencode`: `bun test test/tool/session-surface-parity.test.ts` — registered Code/lazy native Session tool executes the same-Session attachment index and content-read leaf (not a second implementation).
- Same-Session retrieval cases assert Unicode-safe original byte pagination, final reconstruction, stale/malformed cursor refusal, cross-Session denial, revocation, native tool media delivery, and retrieval of an early user upload **after two compaction checkpoints**.
- `bun run typecheck` succeeds in Core. The OpenFork package has a **separate preexisting dirty-checkout error** at `src/session/prompt.ts:3326` in the concurrently modified `agentGoalInstruction` path; do not represent the whole package as typecheck-clean.
- `git diff --check` on touched files, plus source-only OXP parity verifier, should be part of the release gate. No deployment/reload is implied by source edits.

## Next falsifiable experiment

Use an original 8–120 KB user-pasted mission with a unique acceptance sentinel. Create an audit Swarm task, then add a staged review after at least one compaction, rediscover the handle with `session(action="attachments")` and select it in `task.batch`. Verify: selected text (hash and sentinel) enters the *right* worker's first provider request as fenced source text; an unselected sibling receives none; a revoked handle fails before insertion; on restart the same key is either satisfied or visibly requires repair. Compare a fixed suite on at least one small and one large model against the former staged-task rejection and against hand-copying every brief into each prompt. Record task success, wrong-call rate, retries, token cost, latency, false-success count, and unauthorized egress. Do not equate grant creation with provider inclusion or understanding.

**Independent same-Session experiment:** compact away the original mission, then switch agents and models **within the same existing Session**. Ask the new agent to retrieve a specific earlier user upload without prompting it to reattach anything. Verify the exact source sentinel and SHA-256 of the reassembled full upload, that the correct native tool is chosen without hallucinated paths, that original content reaches the provider only following the explicit `attachment.read` call, and that a second unrelated old upload is not opened. Repeat for text, image and PDF across providers with different tool-media support. Source-level dispatcher tests do not certify this live model trajectory.