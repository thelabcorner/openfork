# T10 final-hook windows — owner routing (coordinator, 2026-11-30)

Scope: route the three RED-witnessed windows to their authoritative owners.
No supervisor-owned source is edited here; witnesses live in coordinator-owned
`packages/opencode/test/supervision/host-action-final-hook-windows.test.ts`
(currently 0 pass / 3 fail, expected FAIL — do NOT relabel).

## RED1 — userState Stop bypasses the final hook

- Witness: `host-action-final-hook-windows.test.ts` RED1. `stop_requested`
  injected inside `ctx.ask` (after the gate's final `current()`), outcome
  `"executed"`, file written; expected `blocked` + absent.
- Owner seam: gate checks `userState` at
  `packages/opencode/src/supervision/action-admission.ts:81` (`check`) and
  re-checks at `:177-179`, but the last-reversible-point contract
  (`packages/opencode/src/tool/write.ts:128-133`) passes only
  `{filePath, relativePath, content, bom}` to
  `ctx.authorizeBeforeWriteMutation` — no `userState`, no Stop token, no
  `ctx.abort` consultation anywhere in `write.ts`.
- Required owner fix: bind the authoritative `userState`/Stop (and full
  ActionKey: `callID`/`attemptID`/`sequence`/`proposalNonce`, currently
  unbound at the hook) into the hook payload, or re-read the authoritative
  owner + permission at the leaf immediately before `atomicWrite`
  (`write.ts:134`). RED1 must flip to `blocked` + absent before close.

## RED2 — byte-identical no-op yields an applied receipt with zero witnesses

- Witness: RED2. Pre-created byte-identical file → `asks()==0`,
  `guards()==0`, gate proceeds to `executed`/`applied`.
- Owner seam: no-op early return at
  `packages/opencode/src/tool/write.ts:71-85` skips `ctx.ask` AND the final
  hook; the gate (`action-admission.ts:186-201`) still records
  `issued → admitted → applied` on leaf success.
- Required owner decision: either (a) route no-ops through the same
  authorization witnesses before recording `applied`, or (b) explicitly
  scope no-ops out of the admission fence with a distinct receipt
  disposition (never `applied`). RED2 encodes the current expectation;
  update it only when the owner decision lands.

## RED3 — post-hook permission deny is not re-verified before the syscall

- Witness: RED3. `humanPermission` flipped to `denied` after hook success,
  before `atomicWrite` → outcome `"executed"`.
- Owner seam: `packages/opencode/src/tool/write.ts:128-134` — hook return
  flows straight into `atomicWrite` with no re-verification window.
- Required owner fix: re-verify permission/Stop after hook success and
  before the first externalizing syscall, or document the hook as
  advisory-only with the residual race explicitly scoped as unsupported.
  RED3 must flip to `unknown` + absent (or the scoped-unsupported ruling
  recorded here) before close.
- Adjacent: formatter rewrite path `write.ts:136-141` writes different
  bytes after hook approval with no second hook call (suite uses `.txt`
  where the formatter is a no-op — unexercised).

## Non-goals / explicit scope

- No general `enforce`/`hardSteer` capability; `enable(enforced)` still
  refused; the hook is dormant in production.
- Nested Code / CapabilityGateway, MCP, direct, provider-executed native,
  and signed/opaque routes are not intercepted — unchanged.
- Live two-model L1 gate, production dispatcher wiring, T11–T15: separate.

## Later source hardening (2026-11-30; supersedes the unexercised formatter note)

- The three RED windows above were historical failure witnesses; the current
  isolated `host-action-final-hook-windows.test.ts` is 3/3 GREEN only when
  its synthetic host provides the optional abort/recheck/no-op guards.
- A further RED test used a deliberately mutating `.csmfmt` external formatter
  and proved that a host-gated native `write` could run that executable
  *after* the one approved filesystem effect. A narrow `write.ts` change now
  suppresses formatting whenever either CSM final mutation hook is present.
  The ordinary ungated formatter path still passes its BOM/EOL regressions.
- Another RED test proved `runTypecheck: true` was accepted on a guarded
  native write; the opt-in guarded route now refuses it **before any effect**
  because that subprocess needs separately authorized invocation.
- Exact commands, process receipts, independent source-review finding and
  remaining release limits are in
  `T10_POST_WRITE_EXECUTION_FENCE_2026-11-30.md` (38/38 focused passing).
- Production CSM hooks are still not installed; this work does not close
  real Stop-vs-syscall linearizability or the nested/remote route matrix.
