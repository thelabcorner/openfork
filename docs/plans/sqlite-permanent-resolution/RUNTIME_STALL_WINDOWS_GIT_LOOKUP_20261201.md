# OpenFork runtime stalls — bounded native Windows Git lookup optimization

**Date:** 2026-12-01  
**Scope:** Source-only optimization in the core Effect process spawner. No user data, installed binary, live process, databases, or session state modified.

## Observed failure mechanism

Two instrumented CPU captures from the installed external Node 24 sidecar on December 1 show `resolveCommandAttempt -> whichSync -> sync4 -> statSync` in the blocking main-thread call stacks. The second stall captured about 12.41% of its 2,216 samples in one such sanitized stack. This is one **measured source of synchronous CPU work**, not proof that every 2-3 second sidecar stall was caused by Git or executable lookup.

`packages/core/src/cross-spawn-spawner.ts` uses `cross-spawn`. On Windows, cross-spawn resolves bare commands synchronously, scanning a long PATH via `which.sync`/synchronous fs calls before launching. The installed Windows environment has 62 PATH entries and resolves bare `git` to a native `git.EXE`.

An earlier attempt to replace cross-spawn *generically* failed compatibility tests, especially `node.cmd` and quoted args. This change explicitly **does not** repeat that attempt.

## Narrowly scoped implementation

- New `packages/core/src/windows-git-native-executable.ts` asynchronously locates only bare `git` on Windows. Its result must be an **absolute .exe** and the effective PATH must contain only absolute, nonempty directories. Shell commands, relative or ambiguous PATH, altered PATHEXT, URL/relative cwd, missing native Git and all other commands return no candidate and use the **unmodified cross-spawn** path. A PATH-first `git.cmd` must remain PATH-first.
- In `packages/core/src/cross-spawn-spawner.ts`, a verified candidate launches via `node:child_process.spawn` using the **same args and spawn options**. All other invocations retain cross-spawn, including shebang and command shim handling. The result is delivered through the original Effect/deferred stream/kill path.
- The resolver uses async fs and a **3-second, at-most-16-key per-process cache** (keyed by effective PATH/PATHEXT) to coalesce repeated lookups while respecting rapid PATH changes. It never mutates process cwd, environment or Git config, never runs a command to resolve Git and does not log path values.
- The asynchronous callback checks owner cancellation before launching: an interrupted Effect scope cannot spawn after a delayed resolution. No command is ever replayed on an uncertain dispatch outcome.

## Validation (Windows, repository checkout)

1. Node 24.21.0 isolated process benchmark, 12 `git --version` launches in each mode (same PATH and arguments):
   - Existing `cross-spawn` call: **32.50 ms median synchronous launch block**, max 34.30 ms, 385.89 ms total synchronous time.
   - Verified native `git.EXE` call: **4.29 ms median synchronous launch block**, max 4.87 ms, 51.60 ms total synchronous time.
   - Native Git path lookup: **91.25 ms initial async wall time**, then **0.51 ms median** repeated cached resolution. This *shifts* cold lookup cost off the main isolate; it does not make the first command faster end-to-end.
   - Relative to the existing synchronous call, repeated native Git launches reduce the measured main-thread blocking cost by approximately **7.6×** in this isolated benchmark. This is not an overall app-performance speedup claim.
2. Resolver tests: `bun test test/effect/windows-git-native-executable.test.ts --timeout 30000` — **5 passed**, 18 assertions. Covers literal command, cache coalescing, PATH-first .cmd, ambiguous PATH, altered PATHEXT, relative cwd, unavailable native executable and unchanged process.cwd.
3. `bun test test/effect/windows-git-native-executable.test.ts test/effect/cross-spawn-spawner.test.ts --test-name-pattern 'git|Git|Windows-specific' --timeout 30000` — **12 passed**, 25 unrelated tests filtered, 34 assertions. Includes actual Git config overrides and materialized worktree CRLF policy, Windows explicit shell and .cmd scripts with spaces, and a new **Git shim precedence** spawner integration test.
4. `bun run typecheck` from `packages/opencode`: **passed**, including imports of the modified core module.
5. Scoped `git diff --check`: passed. Core-wide `bun x tsgo --noEmit` is still blocked solely by the pre-existing generated migration checksum overload error in `test/migration-checksum.test.ts:17`. No diagnostics in changed files.
6. Earlier legacy codec tests from the same investigation: **25 passed, zero failures, 131 assertions** after replacing the separate measured JS CRC hot loop with native `node:zlib.crc32`.

## Outstanding gaps and operational boundary

- The change affects only the core Effect spawner's **native bare git.exe** path. Other `cross-spawn` usage (e.g. the synchronous API in `packages/opencode/src/util/process.ts`) and non-Git commands remain unchanged. Sanitized CPU capture cannot prove which specific executable was in every sample.
- The user restarted multiple sessions while the two-slot profiler was exhausted; memory windows show recurring ~2.9s stalls, high but transient JS heap growth up to ~5.94 GiB and existing OXP Session-WAL admission contention. Those sources are **not proven fixed** by this lookup optimization.
- The currently running OpenFork app **does not contain** these source changes. A separate candidate installer was built after this validation and independently verified (see `RUNTIME_STALL_DELAYED_CPU_PROFILING_PHASE5_20261201.md`). **It has not been installed or launched.** Preserve Session and OXP history fail-closed semantics; coordinated installation/relaunch is still needed to measure actual *post-startup* stall stacks.
