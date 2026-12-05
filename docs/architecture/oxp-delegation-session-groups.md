# OXP delegated-worker grouping: source-owned naming and provenance

## Owner map

1. **Identity producer:** MCP ingress supplies an optional ChatGPT/OpenAI session correlation. The OXP `openfork_info(action="status", sessionTitle=...)` handshake persists the normalized source title. A correlation is pseudonymized before entering the native grouping path; no fake OpenFork Session is fabricated to represent the external conversation.
2. **Durable title read:** Core `OxpActivity.sessionTitle` resolves verified source metadata. A temporary title-read failure preserves the pseudonymous correlation; it must never merge sessions into a shared connector/root group.
3. **Pure group projection:** `packages/core/src/oxp-activity/delegation-group.ts` creates a stable `oxp-session:` owner identity from the pseudonymized reference. Group ID is independent of title and filesystem root. A verified source title takes precedence; a worker's explicitly supplied model-authored title can be provisional when the source title is unknown. Both paths reject synthetic OXP fallback labels. **Without source correlation or a meaningful title, there is no implicit navigation group.** The worker remains a reachable standalone native Session.
4. **Native group owner:** `SessionGroup.resolveOrCreate` persists the group and reconciles only verified source-title changes. Missing/temporary titles cannot downgrade a known name. Membership and execution are durable, and the frontend projects the persisted group instead of making up names or group ownership.
5. **Model-side contract:** `openfork_worker.start` requires an explicit meaningful task title; `batch_start` requires a descriptive batch title and an explicit task title for each worker. Generic names (`OXP delegated worker(s)`, `OXP delegated batch`, `OXP session`) are invalid and fail **before any worker is admitted**. The model tool description and ingress server instructions both communicate this contract.
6. **Batch control:** Batches create their own durable `SessionGroup` handle before admitting workers. Each batch remains independently addressable by its ID. No migration or naming operation can collapse it into a source-session group or remove its locked worker memberships.

## Backward compatibility and historical repair

The forward migration `20261025153900_oxp_delegation_titles` runs transactionally during normal database migration at startup.

- A historically shared `OXP delegated workers` connector/root group is not a real parent. When its legacy ID, ownership and member origins prove that classification, it is detached and deleted. All native worker Sessions, per-session meaningful titles, execution owners, and unrelated group memberships remain intact; `session.group_id` is re-pointed to any other membership or made null.
- A historical `OXP delegated batch` retains its exact group ID, ownerRef, lock policy and worker membership. Its title becomes the earliest explicitly stored meaningful worker title (followed by a truthful additional-worker count), without inference or model calls. When no meaningful stored child title survives, its display name becomes `Untitled batch #<stable ID suffix>` rather than retaining the forbidden synthetic name or fabricating task meaning.
- The migration changes neither worker prompts nor current workers' liveness or authority. It is idempotent; only groups with proven OXP ownership match. Unknown groups and unrelated user-created groups remain untouched.

## Invariants and verification

- No generic OXP navigation groups from start/batch_start, even when ingress correlation is absent.
- Every titled source conversation has a stable group identity across root moves and source title edits.
- A provisional worker title cannot overwrite a previously verified source title.
- Independently originated tasks never merge solely because their creator used the same root or connector.
- No worker is stranded by batch or migration failure; batch IDs and locked memberships remain durable.
- Core pure projection, OXP native worker control, transactional migration and idempotence regressions are exercised under Bun. Production changes take effect only when the new binary starts and applies the forward migration; no live database is edited by test code.
