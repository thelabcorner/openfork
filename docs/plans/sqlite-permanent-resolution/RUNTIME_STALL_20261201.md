# Restart-dependent OXP admission and common-runtime stalls — 2026-12-01

**State:** Source-level Windows sidecar selection defect patched; candidate rapid NSIS installer built; installed app unchanged. Common-runtime stall source and production independent-ledger cutover remain open.

## Verified runtime evidence

- OXP after restart still logged SQLITE_BUSY, OXP_HISTORY_UNAVAILABLE on read-only tools, and a primary connection queued for about 29,619 ms. Fingerprint 58421454 is exactly the statement begin immediate; the primary was waiting for a WAL writer. Do not mistake the waiting primary for the as-yet-unidentified lock holder.
- Logs from runs 20261201T071627 (before restart) and 20261201T170534 (after restart) identify both sidecars as electron-utility-sidecar with effective 4,096 MiB V8 heap.
- Worst observed event-loop delay before restart: 3,879.731 ms, with 40.976 ms GC maximum in that sample. After restart: 1,841.299 ms, with 11.102 ms GC maximum. The common JavaScript scheduling stalls exceed concurrent reported GC pauses and are not explained by a SQLite semaphore wait alone; the exact synchronous culprit remains unproven.
- Before restart a sample reported 8 active V1 drains, 38,393 resident parts, 8,656 resident messages and 54.3 million known payload code units. After restart a sample reported 6 drains, 33,380 parts, 7,079 messages, 39.66 million known payload code units, 2,379 MiB heap and 3,272 MiB RSS. These counters do not prove a leak while work is active; their known string payload size is far less than overall V8 heap size.
- Before restart the last sample held roughly 1,555 MiB heap / 2,832 MiB RSS with ZERO active V1 drains. Persistent scope/project caches deserve analysis, but must not be evicted automatically without an audited owner-lifetime contract.
- Current runtime counters: compression inline fallback max 33 ms; no decompression backlog; 7 cached projects, 28 active scoped-cache owners, 143 resident instance service values. The older run ended with 11 projects and 233 service values. InstanceLease explicitly lacks production-authorized idle eviction. V1 drain projection has an ensured close hook in SessionPrompt.run, so active drain counts are not proof of leaked handles.

## Confirmed launcher defect and applied source patch

- Windows HKCU user environment explicitly requests Node (OPENFORK_SIDECAR_HOST=node, configured Node executable, old-space 32768 MiB), but an OXP-spawned process inherited an empty process-level HOST value. All packaged external Node resources exist. The installed launcher only read process.env, so the Node backend opt-in silently failed when a parent retained an old environment block.
- Modified packages/desktop/src/main/sidecar-node-host.ts, server.ts, and sidecar-node-host.test.ts to recover ONLY those three exact HKCU REG_SZ values with bounded shell-free reg.exe calls when inherited keys are absent, preserving any explicit process-level override or opt-out. Registry is read-only; user secrets and other registry keys are not enumerated or logged.
- Verification: focused Bun test 7 passed, 0 failed, 16 expectations; desktop tsgo exit 0. Actual HKCU probe with deliberately empty inherited variables selected Node 24 x64 and 32,960 MiB effective heap.

## Candidate installer

- Canonical rapid Dev NSIS package built and OXP/resource verified:
  W:\Dev\OpenForkBuilds\installers\e20de7f93f88d30634f7\OpenFork-Dev-Rapid-win-x64-e20de7f93f88d30634f7.exe
- SHA-256: 8b71dfd0d4be03da630cc61b0ab485decfdecb711138df61021073ff3b25a104
- OXP tunnel-client v0.0.21 verified; Node package staging integrity: 7 compiled and 21 native files verified. The build-time staged Node runtime gate was SKIPPED because the build process also inherited stale user-environment variables. This is a verification gap, not a passing result.
- Independently tested the newly compiled Node sidecar with the isolated backend probe: Node 24.21.0, effective heap 32,960 MiB, HTTP health 200. No installed app, live database, sessions or grants were touched by that probe.
- This installer packages a heavily shared/dirty development worktree. It is a candidate mitigation, NOT a certified permanent reliability fix and NOT installed.

## Next acceptance

1. Only with coordinated user permission, install candidate and fully exit/relaunch the desktop. Confirm actual installed log role external-node-sidecar, heap and HTTP health.
2. Under ordinary simultaneous worker load, correlate event-loop/GC stalls and retained objects with OXP admission and primary permit-owner diagnostics. Separate legitimate active histories from permanent instance cache retention; no blind eviction/restart of active mutations.
3. Finish independent OXP ledger production P5/P6 routing with exact EventV2, HTTP/ACP/Session, migration provenance, historical replay, deletion, immutable claim fencing and old-binary exclusion. No partial cutover or assumed retry for unknown mutation outcomes.

**Conclusion:** Proven stale-environment selection fixed in source; a separately observed common-runtime stall and shared WAL mandatory admission dependency are still NOT fixed in the installed product.
