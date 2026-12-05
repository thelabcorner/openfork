# T10 post-write executable side effects — targeted RED/GREEN (2026-11-30)

**Status: verified isolated source hardening, LAB L0 only; production CSM enforcement is OFF.**

## Why this work was necessary

A CSM-authorized native `write` calls its host-supplied final effect hook under
the file lock, then performs its first atomic write. The previous code also
called `Format.file` afterward. `Format.file` is not a pure computation:
`packages/opencode/src/format/index.ts:87–128` discovers arbitrary
configuration-provided formatters and executes them as child processes with
the host environment and directory. Those processes can modify the target
and other files independently, then the native `write` could issue another
`atomicWrite` to restore BOM/line endings, with no new CSM approval.

The optional `write` argument `runTypecheck` creates a further possible
external process after the first write. Neither execution is independently
claimed by the current CSM action key or protected by the native final hook.

## Scoped source change

- `packages/opencode/src/tool/write.ts` refuses a `runTypecheck: true`
  request **before any filesystem, permission, or subprocess work** when
  either CSM final-effect hook (`ctx.authorizeBeforeWriteMutation` or
  `ctx.recheckBeforeWriteMutation`) is present. This is an explicitly
  unsupported composite action until an independent typecheck leaf is
  authorized. No ordinary ungated `runTypecheck` behavior changed.
- Following an otherwise authorized native write, `Format.file` is
  **suppressed** when either CSM hook is installed. It cannot run another
  executable or write different unreviewed bytes. Only the first native
  `atomicWrite` is part of the host-authorized effect. Ordinary writes,
  without hooks, continue running configured formatters and preserving BOM
  and line-ending behavior.
- No CSM hook is installed in production `SessionTools.context()`; this
  change only constrains a caller that explicitly supplies a hook. Existing
  `enable(enforced)` remains refused.

## Independent deterministic tests

Added two adversarial cases to
`packages/opencode/test/tool/write.test.ts` using disposable test files.

**Formatter RED** (before source repair): a configured custom formatter
used `node -e` to add a marker file and append bytes after a gated native
write. The new test demanded the original approved bytes and no marker.
Process `proc_5c9203382e8644d6b97d16a92923b28d` exited **1**
(**0 pass / 1 fail**, 3 assertions); actual file contained unaudited
formatter bytes. After the opt-in formatter suppression, the same test
(`proc_aa915f6bb13546b595d66a1576a891a2`) exited **0**
(**1 pass / 0 fail**, 4 assertions).

**Inline typecheck RED** (before source repair): a guarded write with
`runTypecheck: true` was expected to fail before writing or invoking
human permission/CSM final hooks. Process
`proc_5261965546f34c7eb8144c1336a974d9` exited **1**
(**0 pass / 1 fail**); the write returned Success. The new pre-effect
refusal prevents this compound operation.

**Final focused GREEN**:
`cd packages/opencode && bun test test/tool/write.test.ts
test/supervision/host-action-native-write.test.ts
test/supervision/host-action-final-hook-windows.test.ts
test/supervision/host-action-fixed-composition.test.ts --timeout 60000`

`proc_5db265e1c1a24b08b421ac284ab4948c` exited **0**:
**38 pass / 0 fail / 111 assertions**, four files. The suite includes
both new negative tests, previously existing native host-action
SQLite/actual-WriteTool cases, the CSM final-hook and permission/Stop
windows, and the ordinary write formatter BOM/EOL regressions, which
still pass when CSM hooks are absent.

**Typecheck truth:** `packages/opencode bun run typecheck`,
process `proc_9270eab3e15246c7b534cb0fceaacd09`, exited 2 with
only seven known CLI stats / `MessageV2.historyPage` type errors in
`src/cli/cmd/stats.ts` and `test/cli/stats-stream.test.ts`.
No diagnostics reference `write.ts`, the new tests, or CSM source.
This is **not** a globally successful package typecheck.

## Independent supervised source review

Session `ses_dd5266379ffe6rVP7vN4umkc1v` was steered away from
repeating earlier T00/T01/other suites and assigned a read-only review
of `write.ts:123–164` and `format/index.ts:87–130`. Its reviewed
findings (message `msg_22ec504c40019AqH0Lr8LVtAn3`) agree that the
formatter is a separate unrestricted subprocess, that suppressing it
on explicitly gated writes is the smallest safe policy, and that the
existing no-op case and residual Stop-vs-syscall race must remain
explicitly unproven. The reviewer did not edit source or rerun tests.
The reviewer correctly noted that a CSM receipt must eventually
distinguish formatter-suppressed exact bytes from normal formatter
output; this is a **remaining metadata/receipt design gate**, not
proof of existing durable attribution.

## Remaining production blockers

- No authoritative CSM host installs the hooks at provider-visible
  `SessionTools.executeTracked` or at the distinct nested Code,
  MCP, direct or provider-executed leaves; unsupported paths must not
  falsely advertise enforcement.
- A callback followed by a filesystem syscall cannot atomically order
  an operator Stop/permission transfer. `ctx.abort` and the optional
  live recheck mitigate selected intervals but are cooperative, not
  universal linearizability.
- No-op pre-read and action-claim admission must be atomically bound at
  a true host leaf. The `isNoop` lab input is not production authority.
- CSM output/receipt does not yet record formatter suppression or
  separately approved typechecks. No L1/L2 model-backed acceptance.
- Other tool classes, formatter/plugin entry points, and native post-write
  consumers are not certified. Do not generalize this native `write`
  test to all tools.

**Safety/ownership:** only the existing isolated CSM worktree was edited.
No original/shared checkout changes, production runtime configuration,
user workspace files, paired live CSM auditor experiments, commits, pushes,
installers or deployments were performed by this slice. The separately
supervised existing OpenFork session was used for independent source review.