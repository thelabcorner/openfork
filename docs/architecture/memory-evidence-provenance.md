# Memory evidence resolution: native Session ownership vs external roots

## Problem and invariant

An agent attempting to remember a human correction or a real tool result commonly supplied `source_type: "user_message"` or `"tool_output"` without `session_id` and `message_id`. The verifier correctly rejected those claims, but the tool offered no source-resolution path. Agents could then incorrectly switch to the more permissive `test_result` label, which is **not** evidence of a test having been run.

Memory evidence is a **durable identity assertion**, not a semantic-entailment proof. Never use a guessed ID or relabel an unverified observation solely to get an active memory row.

## Execution contract

For the real native V1 Session tool, `tool/memory-evidence-context.ts` resolves only missing identities from the trusted `Tool.Context.messages` and `sessionID`:

- `user_message` without explicit IDs chooses the latest **explicitly user-owned semantic** user-role turn. It must not borrow human ownership from a later host/scheduled/compaction continuation. A nonempty `excerpt` can uniquely select an older actual human message.
- `tool_output` without explicit IDs chooses an **exactly unique** completed/errored, non-memory tool part in the current turn. A nonempty `excerpt` can uniquely identify a matching historical tool result. Multiple matches fail with bounded, actionable candidate IDs; the agent must supply a precise reference rather than silently choosing one.
- Supplied complete references are not rewritten; claims about a different Session are never remapped. The host/direct `retention: "none"` route never infers evidence.
- After resolution, `exchange/memory-evidence.ts` still queries durable Session + message + part ownership, semantic user provenance, and project/workspace scope. Inferred IDs have exactly the same authorization/referential checks as explicit IDs.

## Surface matrix

| Surface | Executor / context | Missing identifier behavior | Boundary |
| --- | --- | --- | --- |
| Native chat and worker V1 tool | `MemoryTool` → `resolveCurrentEvidence` → `ExchangeMemory.execute` → `MemoryEvidence.verify` | Context-owned inference when unique | Real Session provenance and DB authorization |
| Native lazy / Code tool gateway / ACP when dispatched *into* native Session | Same native `MemoryTool`, not a second implementation | Native behavior only when the gateway carries a genuine `Tool.Context` | No fabricated Session context |
| OXP independent root | `OxpMemory` → `ExchangeMemory.executeRuntime` → `MemoryEvidence.verify` | Requires explicit IDs; error points to Session history | OXP approved-root authority is **not** Session ownership |
| OFXP peer | `OfxpMemoryCapability` → `ExchangeMemory.executeRuntime` → verifier | Requires explicit IDs | Peer root grants do **not** imply ownership of an OpenFork Session |
| Other inbound MCP/external callers | Only their supported authorized owner/dispatcher, if present | No implicit native context | Never synthesize Sessions or evidence from root grants |

This is an intentional security/lifecycle exception to identical *ergonomics*, not to evidence verification. Standalone external callers must first retrieve real Session evidence through separately authorized supervision paths. No new inbound message-inspection authority has been granted.

## Verification and known limits

- `bun test test/exchange/memory-evidence-context.test.ts test/exchange/memory-evidence.test.ts test/exchange/memory-runtime.test.ts` exercises resolver behavior, forged/host/cross-scope rejections, DB identity checks and the read runtime boundary.
- The tests use the actual native resolver and database verifier. They do not certify a packaged UI or live OXP/OFXP deployment.
- `test_result`, `file`, and `git_*` references are not independently verified for semantic truth by the current message-evidence guard. Do not use them as substitute message references. A separate source-integrity design is required before automatically promoting evidence from external artifacts.
- No existing memory records are rewritten by this change. Existing bad/ambiguous records should be audited separately rather than silently reassigned to different sources.
