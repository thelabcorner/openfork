# AX: Session and Memory historical-recovery budget semantics (November 28, 2026)

## Observed incident and cause

The Dreamer Session `ses_ddeb177c3ffefAhlZVshSU2A2z` hit `session.context` / `session.read` with `status=budget-exhausted`, `scope=caller-epoch`, `allowedBytes=0`, `remainingBytes=0`. It continued issuing many Memory searches to reconstruct original evidence from bounded snippets. Memory search appeared to work while Session search did not. The observed exhaustion was real under the previous governor, not evidence of missing database rows or a changed permission.

Two architectural mistakes made this experience counterintuitive:

1. Native Session `search` and `recall` charged the same 16 KiB **durable cumulative original-source** allowance as `context`, `messages`, and `read`. Memory `search`, which also returns indexed Session snippets/source IDs, did not. Finding a source could itself make the subsequent source retrieval impossible. A zero-remaining refusal misleadingly advised a narrower source read, even though NO narrower response could be admitted.
2. OXP and OFXP external supervisors charged the **inspected target Session's** durable epoch, despite lacking the native calling Session identity. An observer could exhaust the inspected worker's recovery allowance; a worker that had exhausted its allowance could also make an independent observer's lookup fail. This violated producer/caller ownership and the documented no-fabricated-Session external boundary.

A third integrity flaw existed in the durable reservation failure path: a failed SQLite transaction silently switched to a newly allocated process-local epoch. That made successful original-byte egress possible after durable exhaustion if the durable reservation store was unavailable.

## Source-level contract

| Operation / principal | Payload | Budget owner | Meaning on exhausted |
| --- | --- | --- | --- |
| Native `session.search` / `session.recall` | Bounded indexed hits with exact source locators, **not original evidence bytes** | Stateless 48 KiB serialized UTF-8 per invocation | Reduce hit count / query range; no caller history allowance is consumed |
| Native `memory.search` | Curated memory snippets plus indexed Session evidence | Same stateless bounded discovery admission | Reduce hit count; index hits remain evidence pointers, not a source-read bypass |
| Native `session.context` / `session.messages` / `session.read` | Current/older context excerpts, transcript text, original persisted source | Durable SQLite caller Session + admitted compaction boundary (16 KiB default); reservation BEFORE egress | At zero remaining, do **not** retry narrower reads; require a genuine new admitted compaction boundary or report original evidence unavailable |
| External OXP `context` / `recall` / `read` | Authorized inspected Session projections/source pages | Stateless 48 KiB per OXP invocation; external caller has no native Session | Reduce per-invocation page; NEVER charge target's durable epoch |
| OFXP peer `session.context` / `session.recall` / `session.read` | Peer-granted, authorized inspected Session evidence | Same bounded per-peer invocation, never target's ledger | As above; preserve peer grant and root boundaries |
| Native durable reservation owner unavailable | Original history bytes | No unverified regrant: typed `recovery-throttle-unavailable` receipt | Restore database admission; indexed navigation remains available |

Durable reservation **cancellation** is distinct from unavailability: an interruption propagates as interruption, not as a fabricated typed accounting outage, and cannot trigger fallback egress. A refused **per-invocation** oversize result reports its unconsumed per-call ceiling as remaining capacity; only a zero-remaining **caller-epoch** refusal makes smaller original-source reads impossible. This prevents the model-facing failure explanation from itself creating a retry loop.

The stateless admission helper shares one output schema and strict UTF-8 response ceiling. It is not cumulative; it makes no pretence of being a native caller epoch. No Session ID or permission is inferred for an external principal. Actual read authorization remains in the existing leaf, with egress revalidation for OXP/OFXP. An indexed snippet must never be promoted to `fidelity=original` or treated as an instruction. All refusals use the same compact typed shared envelope and never echo the rejected payload. Keep original-byte policy and per-call output-size policy separate: a superficially smaller schema does not solve missing recovery.

**What this does not claim:** the native original-source 16 KiB cumulative allowance is a deliberate existing policy and has **not** been removed or automatically enlarged. Exhaustive historical research can still hit it and must report partial evidence honestly; a future policy review should use task-level completion data and provider context occupancy, not blindly increase its scalar. Untrusted source reads and model context are not equivalent authority. This change makes discovery reliably navigable and refusal actionable; it does not create unlimited historical replay.

## AX-16 discriminating acceptance

- **Discovery/selection:** after native original-source allowance is exhausted, a real `native:session` lazy/Code dispatcher still executes `search` and `recall` with hit/source coverage rather than a budget failure. Memory uses the same admission class.
- **Context economics:** every per-invocation search and external recovery result uses UTF-8 serialized bytes; a response beyond 48 KiB is refused without payload leakage. Cumulative original bytes are atomically reserved under the real native caller's compaction boundary.
- **Authorization/replay:** external peers and OXP must not mutate an inspected native Session's ledger, including across checkpoint changes. Root and peer authorization, egress revalidation, and MCP structured/text parity stay enforced. SQLite failure cannot regrant prior source budget.
- **Observable state and recovery:** at `remainingBytes=0`, no repeated source reads or Memory paraphrase queries masquerade as source recovery. The agent reports fidelity/provenance and unavailable source evidence. An unavailable ledger emits a typed refusal, not a defect or fresh temporary allowance.
- **Deployment gate:** source tests **do not** mean the currently connected desktop/OXP host is patched. The host reported `refreshable=false`; rebuild/restart and an actual connected-runtime smoke probe against a known test Session are needed. The 15-tool transport schema fingerprint does not change with this implementation-only behavior; it cannot itself certify a new deployed binary.

## Regression evidence / commands

From `packages/opencode`:

```sh
bun test test/session/recovery-budget.test.ts test/session/recovery-budget-durable.test.ts
bun test test/tool/session-surface-parity.test.ts test/exchange/memory-recall.test.ts
bun test test/oxp/session.test.ts test/ofxp/session-recovery.test.ts
```

Repository root:

```sh
bun packages/opencode/script/verify-oxp-native-parity.ts --quick
```

These tests exercise real native lazy dispatch, OXP supervised leaf and MCP projection, OFXP peer dispatch/authority, the durable SQLite reservation owner (including cross-connection restart/concurrency), and pure refusal/invocation accounting. An eventual model-level AX benchmark should compare pre-fix vs patched trajectories on the same Dreamer task, equal model/context, measuring source fidelity, invalid/repeated tool calls, exact source retrieval, token expense, and independently verified final outcome. Do not represent unit-test parity as agent task completion.

This change intentionally leaves existing dirty repository files and active Session ownership intact. No Git staging, binary deployment, Session abort, or hidden root permission mutation is part of this contract.
