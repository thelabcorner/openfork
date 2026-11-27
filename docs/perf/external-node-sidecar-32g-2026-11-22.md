# External Node sidecar / 32 GiB heap investigation

## Result (updated November 22, 2026)

**A real opt-in external Node 24 x64 launcher has since been implemented and
verified in isolated tests and a physically staged Windows Dev package.**
`utilityProcess` remains the default; it continues to obey the independently
verified 4096 MiB V8 NodeService ceiling. The external Node mode uses a
canonical absolute user-configured Node executable and a separately verified,
bounded `--max-old-space-size` (up to 32768 MiB on a machine with adequate
memory). There was **no automatic migration, installed-app restart, or live-DB
modification**.

The rest of the original section records the **initial preparatory milestone**;
the new runtime and packaging evidence is below.

## Findings

- `server.ts` owns readiness, health, OXP control requests, liveness, logs, and
  bounded shutdown around `utilityProcess.fork`.
- `sidecar.ts` consumes the closed `sidecar-protocol.ts` command union through
  `process.parentPort`; startup credentials travel in the existing start command.
- `index.ts` uses generation-fenced readiness, one bounded port-collision retry,
  a health wait, and shared teardown.
- `electron.vite.config.ts` bundles `out/main/sidecar.js`. `prebuild.ts` builds
  the server bundle but does not stage a Node executable. No verified packaged
  Node runtime is available in this tree.
- No Electron fuse configuration was found in `packages/desktop`; using
  Electron-as-Node through `ELECTRON_RUN_AS_NODE` is not a verified runtime.
- `sidecar-parent-port.ts` normalizes the utilityProcess event envelope and
  Node child-process messages while preserving the exact protocol payload.
  At the original milestone only the adapter existed; the later opt-in launcher
  now selects Node when explicitly requested and its preflight succeeds.
  For Node IPC, `send() === false` is treated as backpressure and never causes a
  retry; only `connected === false` rejects synchronously, and callback errors
  produce a generic diagnostic without reflecting payloads or secrets.

## Evidence and remaining gates

- Node v24.21.0 x64 on this machine reports a 32960 MiB V8 heap limit with
  `--max-old-space-size=32768` (baseline without the flag: 4288 MiB).
- Heap-budget, protocol, readiness, and adapter tests: 16 passed (113
  assertions). Desktop `typecheck` passed after the adapter change.
- `bun run build` completed, including the Electron main, preload, and renderer
  bundles. This validates bundling, not packaged runtime discovery or live app
  startup; the app was not restarted.
- At the original milestone a production launcher and staged resource
  verification were still open; refer to the updated milestones below for
  precisely which gates were subsequently passed.

## Subsequent implementation and independently rerun gates

1. `packages/desktop/src/main/sidecar-node-host.ts`: explicit opt-in
   `OPENFORK_SIDECAR_HOST=node`, trusted canonical absolute
   `OPENFORK_SIDECAR_NODE_EXE`, and bounded
   `OPENFORK_SIDECAR_OLD_SPACE_MIB` (default 32768 only in external Node
   mode). The Node 24 Windows x64 runtime is preflighted by a bounded
   subprocess and verified again by the sidecar's authenticated startup IPC
   runtime report. Invalid/insufficient physical memory and missing Node
   executable fall back to the existing utilityProcess rather than assuming
   environment PATH or Electron-as-Node fuses.
2. `packages/desktop/src/main/server.ts` uses one transport-neutral control
   client for readiness, IPC/OXP and shutdown; fixed a serious failure-path
   bug where a nested Promise `.catch` returned a fallback Server but the
   outer call discarded it. The replacement now returns the actual utility
   server owner instead of binding a dead external child.
3. Real Node24 → Node24 advanced IPC probe verifies BigInt, Buffer, Date, Map,
   runtime backpressure semantics and disconnect-to-exit. Initial Bun parent
   test incorrectly timed out with native Node child; the corrected regression
   runs the parent inside the verified Node executable instead of suppressing
   the failure. `src/main/sidecar-parent-port.test.ts`,
   `sidecar-node-host.test.ts`, `sidecar-protocol.test.ts`: **12 pass**,
   with a fully real Node parent/child probe.
4. `electron-builder.config.ts` now stages the Windows Dev standalone sidecar
   entry, compiled code chunks and native PTY dependency outside ASAR under
   `resources/node-sidecar`; a physical ESM `package.json` defines
   the standalone module boundary. The default packaged Electron utility
   sidecar remains in `app.asar`. This does not bundle a Node runtime:
   enabling external mode still requires the explicit trusted executable.
5. Windows Dev unpacked package was successfully assembled in the canonical
   W: staging area after two independent C:-drive Electron extraction attempts
   failed with Windows EPERM during staging rename. Its standalone resource
   tree had **29 files totaling 69,650,291 bytes**. New
   `scripts/verify-node-sidecar-package.ts` verified byte hashes for
   **7 compiled files + 21 native PTY files** against the source-built
   payload; it then launched the exact unpacked package's sidecar with a
   disposable temp profile/DB. The real child reported **Node v24.21.0 x64**,
   **effective V8 heap 32,960 MiB**, HTTP health **200**, and clean exit.
6. Build scripts now fingerprint the native PTY payload and check the staged
   sidecar before accepting a newly generated NSIS archive. These checks
   remain scoped to Dev Windows; no automatic default switch was deployed.
   `packages/desktop` typecheck passed, and focused native IPC/memory
   diagnostics tests passed.

### Remaining release gates (not silently assumed)

- The unpacked Windows staging package is *not* a complete NSIS-install +
  installed-main-process lifecycle test. Exercise Electron main's actual
  `spawnLocalServer` in an isolated installation with both hosts, OXP
  request/reply, liveness, startup failure→utility fallback and process
  disconnect. Independently ensure no orphan writer.
- Verify a clean NSIS installer embeds and installs exact staged resources,
  and validate upgrade/uninstall/recovery semantics before making it the
  default. Do not overwrite or restart the user's active installation.
- Compare 4/8/16/32 GiB heap budgets under identical realistic
  1/3/6 Session 5k/20k history load; do not assume maximum allowed heap
  improves p95 without GC, application-owner and SQL timing evidence.
- Keep preflight/sidecar executable identity, source-version drift, native
  PTY ABI and the original utilityProcess fallback fail-closed and tested.
