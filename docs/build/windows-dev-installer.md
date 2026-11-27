# Windows Dev installer: one-command, verified incremental build

Run from the repository root:

```powershell
bun run installer:dev
```

For a non-mutating overview:

```powershell
bun run installer:dev --plan
```

For an intentional full rebuild of native CLI, Node sidecar, Electron, and NSIS:

```powershell
bun run installer:dev --force
```

For NSIS builds, the optional `--no-downloads` keeps the archived installer out of Downloads. Bach preview builds **never** copy to Downloads automatically; use `--export-preview` for an explicit export.

## Scope

- Windows x64, **Dev** channel, local NSIS executable, unsigned.
- Always sets `OPENCODE_CHANNEL=dev` and `--publish never`.
- Refuses a mismatched Bun version rather than bypassing the root `packageManager` pin.
- Does not run the installer, restart OpenFork, reset the working tree, commit, push, or modify release/CI build commands.
- The existing `prebuild` remains the source of truth for pinned OXP/Cloudflare payloads, worktree-store preflight, icons and metainfo, and Node/CLI smoke checks. Electron is invoked through the installed `electron-vite` executable after this explicit prebuild: calling `bun run build` would implicitly run `prebuild` _again_, causing redundant work.
- The existing `verify:oxp-package` logic is still executed on every newly packaged artifact.
- Local Dev NSIS now uses the official electron-builder `compression=store` mode, while release/CI config remains unchanged. This is a measured packaging optimization, not a signed-release policy change.

## Why this is faster

| Phase                       | Valid cache hit                                                                     | Invalidated by                                                                                  |
| --------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| CLI (native Bun executable) | Skip compilation, verify source fingerprint and both executable hashes              | CLI-reachable source content, version/options or deleted/corrupt binaries                       |
| Node sidecar                | Skip compilation, verify all three output hashes and shared dependency fingerprint  | Server/shared source content, manifest/version or corrupt/missing output                        |
| Electron main               | Reuse compiled main process                                                         | Its actual Rollup watch modules, bundled Node sidecar, build configuration, or output integrity |
| Electron preload            | Reuse compiled preload / guest runtimes                                             | Its watch modules, source additions, build configuration, or output integrity                   |
| Electron renderer           | Reuse compiled UI bundles                                                           | Its watch modules, source additions, build configuration, or output integrity                   |
| NSIS packaging              | Rebuild installer for any changed bundle, using measured fast local Dev compression | Any compiled output, packaged resource, configuration or missing/corrupt artifact               |

The source fingerprints use **file contents**, not Git HEAD alone, so uncommitted changes and new files are visible. A missing file, changed build option, or modified executable invalidates a cache entry. A double-check after native compilation and again after packaging refuses a build if relevant sources changed while it was running. Only validated artifacts get cache stamps.

Caches and locks live under the ignored repository `.artifacts/build-cache`. Installers live in `W:\Dev\OpenForkBuilds\installers` by default (or `OPENFORK_INSTALLER_HOME`, with a local-appdata fallback). New NSIS packaging uses a **uniquely named external staging directory**, avoiding the mapped files and old `packages/desktop/dist` history that caused Windows locks. Older installers remain untouched.

The archive contains an immutable source-keyed EXE, `installer-cache.json`, `BUILD_PROVENANCE.json`, and `SHA256SUMS.txt`. The installer is copied to Downloads only after verification, and the copied hash must match. Reopening the command on exactly the same source is allowed to return the previously verified installer without invoking NSIS.

For the controlled Bach/Velopack/NSIS comparison, including real OpenFork payload timing, independent file-hash verification, and the opt-in `bun run installer:benchmark` harness, see [`../benchmarks/windows-installer-engines-2026-11-17.md`](../benchmarks/windows-installer-engines-2026-11-17.md). The official local installer continues to use NSIS; do not replace its updater/installation identity based on packaging performance alone.

## Rapid NSIS (compatible installer identity)

For frequent local Dev builds where generation time matters more than download size, use:

```powershell
bun run installer:dev:rapid
```

**This remains a genuine Electron Builder NSIS installer** with the **same Dev application ID, uninstall registry model, shortcut ownership and manual reinstall/upgrade behavior** as the existing `bun run installer:dev` build. It is not a different installer ecosystem. It changes **only local Dev packaging flags**: `compression=store` and `nsis.differentialPackage=false`. CI, signed releases, and the compact/default Dev path retain the existing configuration. This is appropriate while Dev's in-app `UPDATER_ENABLED` flag remains false; it would need reassessment before introducing differential auto-updates.

A prepackaged 881.5-MiB OpenFork payload yielded:

| NSIS mode                                            |       Installer generation |      Installer size |
| ---------------------------------------------------- | -------------------------: | ------------------: |
| Compact (existing differential package)              |              **39.39 sec** |      **216.74 MiB** |
| Rapid (no differential package, stored/uncompressed) |              **11.55 sec** |      **882.64 MiB** |
| ZIP + no differential                                |              **51.31 sec** |      **882.39 MiB** |
| Normal compression + no differential                 | **Stopped after 220+ sec** | No completed result |

The rapid EXE is much larger, so storage, copying and retaining many historical builds can offset some gains. It still avoids any Bach migration risk and produces a normal Windows setup. Rapid installers use distinct artifact names and cache keys (including `no-differential`) so they cannot accidentally reuse the smaller compact package. **A different installer archive does not imply a different installed app.** Both NSIS paths preserve the same Dev install identity.

## Rust fast-preview installer (Bach 0.7.5)

From the repository root:

```powershell
bun run installer:dev:fast
```

The command reuses the **same native and per-target Electron incremental-build stages** as the NSIS command, assembles a fresh Electron application with `electron-builder --dir`, then packages it using **Bach normal compression**. It checks the pinned Bach executable **before compiling**, and again before packaging. It validates:

- Exact pinned `bach 0.7.5` version and SHA-256 before executing the tool. Source commit: `0037105f44afa184daa790ea80a2894b12c22d3c`, Windows tool SHA-256: `A8ACB7B7483F586096B20E31BC386F14CA9A6E8B6B026D8C855C66E49A435DFC`. The known host tool lives under `W:\Dev\OpenForkBuilds\experiments\installer-engines-20261117\bach-target\release\bach.exe`; other machines can explicitly set `OPENFORK_BACH_EXE` and `OPENFORK_BACH_SHA256` after independently building/validating the pinned source. **No downloaded or PATH-resolved arbitrary executable is accepted.**
- Electron's packaged OXP transport manifest and pinned binaries; packed tunnel-client, cloudflared, and Dev CLI bytes against their verified staged sources.
- **Every file** in the assembled application, including native `app.asar.unpacked/node_modules` files (which must **never** be excluded to silence Bach's generic heuristic warning).
- Bach's `check`, archive/file SHA-256 `verify`, parsed installer `inspect`, source stability, Windows PE magic, and copied EXE SHA-256.
- Immutable archive with `BUILD_PROVENANCE.json` and `SHA256SUMS.txt` under `W:\Dev\OpenForkBuilds\installers\bach-preview`. **Preview installers remain outside Downloads by default** to prevent accidental installation over a live OpenFork profile. Use `bun run installer:dev:fast --export-preview` only when deliberately exporting for isolated testing.

**This preview is not the existing NSIS app's installer or updater.** Bach uses a distinct experimental uninstall registry identity `ai.openfork.desktop.dev.bach.preview`, with no `[[migrate]]` rule, and deliberately does not uninstall the NSIS version. Its embedded Electron app still owns the ordinary Dev session/user-data and AppUserModelID identities. **Do not install it alongside the live OpenFork desktop.** The preview is strictly intended for a disposable Windows guest until clean install/reinstall/upgrade/uninstall and desktop/OXP startup parity are independently certified. The existing `bun run installer:dev` remains the normal installer.

### Reproducible isolated Windows install/uninstall smoke

The fastest test image would be Windows Sandbox. Create a .wsb file from a verified Bach preview without running an installer on the host:

```powershell
powershell -NoProfile -File packages/desktop/scripts/prepare-bach-preview-sandbox.ps1 -Installer "W:\Dev\OpenForkBuilds\installers\bach-preview\<archive-dir>\OpenFork-Dev-Fast-PREVIEW-win-x64.exe"
```

This produces `OpenFork-Bach-Preview-Smoke.wsb`, maps the installer read-only, disables guest networking/clipboard/printers/vGPU, and writes guest test results into a **separately mapped** folder. Only adding `-Launch` starts the isolated guest, and it requires Windows Sandbox to be enabled already: it refuses to modify Windows features or reboot the host. The guest script refuses to run outside `WDAGUtilityAccount` and tests silent install, HKCU registration, expected executable/OXP files, silent uninstall, and preservation of a preexisting OpenFork Dev user-data sentinel.

**Current host constraint (2026-11-18):** `Containers-DisposableClientVM` is **Disabled**. The .wsb harness is generated and its host safety checks pass, but the actual guest lifecycle test has **not** been run. Do not promote Bach to an updater-compatible default before it passes in a clean Windows guest; neither `--dir` package parity nor an intact archive proves installation parity.

### Measured current-tree first run (2026-11-18)

A cold full `bun run installer:dev:fast --no-downloads` succeeded on the then-current dirty working tree: **161.3 s total**, including recompiled native CLI, main/preload/renderer, **30.70 s** Electron app assembly, **6.47 s** Bach installer generation, and **4.04 s** later verification. It packed **265 files / 924,259,600 bytes**. This is not a claim that a cold full build takes six seconds. Revisions touching only the renderer benefit from unchanged native/main/preload stages, while the Electron/Bach packaging stages still run and are individually timed.

## Important invariants

1. Price of caching **cannot** be stale output. Cache hits are contingent on both source-content identity and artifact hashes. The Node/CLI owner is responsible for verifying its own dependencies; the renderer and packager have independent gates.
2. A single-writer build lock prevents two concurrent installer commands from mutating the same staging/provenance state. The CLI also has its own writer lock; a live owner is never preempted.
3. If an active process locks a generated file, the build must fail or leave isolated staging intact; do not kill OpenFork or delete earlier artifacts.
4. The local shortcut is **not** the signed release protocol. Production release admission, distribution, update signatures, and CI provenance are separate.
5. An initial run after introducing these caches may still perform full compilation. The warm path is where incremental source checks save work.

## Verification

```powershell
cd packages/desktop
bun test ../../script/build-cache.test.ts scripts/prebuild.test.ts
bun run typecheck
```

The end-to-end command itself checks: pinned Bun; prebuild/manifest; Native CLI verification; Electron entrypoints; NSIS executable existence, minimum size and PE magic; packaged OXP payload; exact CLI equality inside the unpacked application; source stability after packaging; SHA-256 of archived/downloaded installers.

A failed phase never writes a success receipt or replaces an older archived installer. Inspect the phase timestamps printed by the command to determine whether future optimization is justified; do not skip correctness checks speculatively.

## Measured results (November 17, 2026)

- Fresh verified build: **172.4 seconds** (prebuild/native 19.7 s; Electron 84.5 s; NSIS/OXP verification 67.0 s). This run revealed the additional automatic Bun prebuild that the wrapper now bypasses on future Electron compiles.
- Immediately repeated build from unchanged source: **6.8 seconds** (prebuild/native verification 4.4 s; renderer cache verification 0.5 s; archived installer verification 0.7 s; remaining transfer/receipt overhead).
- Warm run reused the exact SHA-256-verified NSIS executable; **no** compilation, packaging, publish, installer execution, or running-app interruption.

These measurements are _not_ a promise that changed-source builds take 6.8 seconds. Modified renderer or native code must invalidate the relevant cache and incur real work. The identical-build figure is a cache-integrity regression, **not the main optimization target**.

### Incremental rebuilds across changed source revisions

The desktop builds **main, preload, and renderer separately** via `electron.vite.incremental.config.ts` and the Rollup watch-file dependency graph in `scripts/electron-incremental.ts`. CLI and Node-sidecar caches are separate again. Changed imported source invalidates the corresponding stage; unrelated stages reuse their hash-verified compiled output. File-name/topology fingerprints also capture newly introduced imports or glob matches.

A controlled renderer-only source edit produced these exact cache verdicts:

| Condition               | Electron main | Electron preload | Renderer             |
| ----------------------- | ------------- | ---------------- | -------------------- |
| Verified baseline       | Reuse         | Reuse            | Reuse                |
| Renderer HTML edited    | Reuse         | Reuse            | **Rebuild required** |
| Original bytes restored | Reuse         | Reuse            | Reuse                |

The probe restored the original bytes and did not trigger an additional full compile or repackage. This is a real **changed-source invalidation test**, but the elapsed duration of a _renderer-only build plus NSIS packaging_ has not been separately benchmarked.

### NSIS Dev packaging benchmark

Electron Builder v26 supports `compression=store` for local fast iteration. An isolated `compression=store` run completed in **60.0 s** compared to **68.6 s** for a previous normal-compression packaging run, with an EXE size of **216.74 MiB versus 216.23 MiB** respectively. Both produced verifiable packaged OXP payloads. The final Dev runner uses `store` and includes compression mode in the content-addressed package key; release/CI config remains unchanged.

A complete verified local run of the updated Dev runner after its compiled inputs were already current finished in **71.5 s**, of which **4.2 s** was native preparation/checking, **2.5 s** was verifying and reusing all three Electron outputs, and **63.6 s** was actually creating and verifying the new NSIS package. No comparison to 6.8 s should be used to advertise changed-source builds.

**Known next bottleneck:** Even a renderer-only change still needs NSIS packaging of the updated application. Do not claim it is instant or reuse an installer containing old code. A future validated incremental app.asar/unpacked-app packaging cache may reduce that remaining phase, but must prove native-dependency correctness, ASAR integrity, installer signing/metadata, and OXP payload parity first.
