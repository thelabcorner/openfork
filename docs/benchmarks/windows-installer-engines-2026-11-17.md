# OpenFork Windows installer engines: measured benchmark

**Date:** 2026-11-17 local (US Central), evidence generated 2026-11-18 UTC

**Status:** Controlled **build-only** investigation. No experimental installer was launched, installed, published, or used to replace the existing OpenFork installation.

## Question and decision criteria

Can a maintained Rust-based Windows installer generator reduce the time needed to produce **a new installer from newly compiled OpenFork code**, without sacrificing installation/updater correctness?

The primary optimization target is **changed-source build latency**, not a cache hit for exactly the same installer. Benchmarks below isolate assembler work from installer-generation work. They are **not** assertions of installation/upgrade feature parity.

### Test fixture and tools

- Host: Windows x64; Electron Builder **26.15.2**, Electron **42.3.3**, Bun **1.4.4**.
- Fixed, already assembled app tree: `W:\Dev\OpenForkBuilds\benchmarks\nsis-store-20261117\win-unpacked`.
- Source tree: **267 files**, exactly **924,357,447 bytes** (881.5 MiB), including `OpenFork Dev.exe`, `resources/app.asar`, executable OXP payloads and `app.asar.unpacked/node_modules`.
- NSIS: existing OpenFork Electron Builder channel/configuration; `compression=store`; one-click user install.
- Velopack: **vpk 1.2.161**, locally installed under the external benchmark directory, no global PATH install. Experimental `packId=OpenFork.Benchmark.Isolated`; `--skipVeloAppCheck` _for packaging comparison only_.
- Bach: **v0.7.5** built locally from **usebach/bach** commit `0037105f44afa184daa790ea80a2894b12c22d3c` and its locked Cargo dependency graph, not a globally installed prebuilt binary. Experimental ID `OpenFork.Benchmark.Isolated.Bach`.
- Everything generated under `W:\Dev\OpenForkBuilds\experiments\installer-engines-20261117`, never the live application directories.

## Packaging results: exact same fixed 267-file input

| Engine and mode                                  | Wall duration |   EXE bytes |    EXE MiB | Versus prepackaged NSIS |
| ------------------------------------------------ | ------------: | ----------: | ---------: | ----------------------: |
| Electron Builder NSIS from prepackaged directory |    **44.5 s** | 227,270,962 | **216.74** |                    1.0× |
| Velopack 1.2.161                                 |  **19.814 s** | 337,795,768 |     322.15 |            2.25× faster |
| Bach 0.7.5 / fast                                |   **3.290 s** | 313,547,504 |     299.02 |            13.5× faster |
| Bach 0.7.5 / normal                              |   **5.817 s** | 281,903,328 |     268.84 |        **7.65× faster** |
| Bach 0.7.5 / best                                |  **94.971 s** | 251,458,664 |     239.81 |            2.13× slower |

The existing one-pass Electron Builder NSIS build was also measured previously at approximately **60 s** including application assembly. That figure must not be conflated with the 44.5-second **prepackaged** baseline above.

**Interpretation:** Bach **normal** is the best observed trade-off for development packaging: 5.8 seconds from an assembled app, about **52.1 MiB** larger than NSIS. The `best` mode is worse than NSIS on both time and size for this payload. Velopack is faster than NSIS but considerably larger on this fixture.

## Complete assembly + fast-installer path

To avoid reporting only a trivial repackaged-input microbenchmark, I separately generated a new app directory using `electron-builder --win --dir`:

- App assembly: **24.386 s**, successful.
- Output: **265 files**, 924,249,800 bytes; packaged OXP tunnel-client **0.0.14** independently verified.
- Bach `normal` on this **newly assembled** directory: **6.181 s**, with all **265** files verified by Bach.
- Combined assembly + installer generation: **30.567 s**, versus roughly **60 s** for a one-pass NSIS build. Compilation of source modules is excluded from both times.

**The two app directories are not byte-identical:** the new `--dir` tree differs only by the **absence** of `resources/app-update.yml` and `resources/elevate.exe`; no new file paths and no different lengths for the 265 common files were observed. These artifacts are added by the NSIS packaging/update path and are an important sign the two installer formats are **not interchangeable**.

## Evidence and artifact integrity

- Velopack produced a **337,795,768-byte** setup and a **330,281,656-byte** full `.nupkg`.
- The Velopack package contains **all 267** original files, with **zero missing files and zero mismatched sizes or SHA-256 hashes**. Its three additional `lib/app` files are `Squirrel.exe`, `sq.version`, and the Velopack execution stub.
- Bach's `check` detected **267** input files (924,357,447 bytes). Each of the **fast, normal, best** archives passed its independent `bach verify` checks for archive SHA-256 and all 267 manifest entries.
- Bach's validator emitted one intentional advisory: **126 files beneath Electron's bundled `node_modules`** are uncommon in generic installers. They were **not removed**; blindly applying `node_modules/**` exclusions would invalidate native/runtime payload fidelity. `--strict` fails on this heuristic warning, so the controlled experiment instead logged and reviewed it without suppressing other validation.
- The new 265-file assembly separately passed the existing packaged OXP verifier; its Bach archive passed the 265-file verification.
- All experimental setup EXEs are **unsigned** and deliberately use separate test identities. **None were executed or installed.**
- Artifact paths, raw byte sizes, SHA-256 hashes and unsigned status are recorded in **`W:\Dev\OpenForkBuilds\experiments\installer-engines-20261117\BENCHMARK_ARTIFACTS.json`**.
- Normal Bach setup SHA-256: `C20EE102F2E0068B3C56694B3CA685B8138664D7AF6F86EAC18C7158CFAB7E5E`
- Velopack setup SHA-256: `2CCDCF374170B2C64E210785D30EA2E77361A6F0FA20D3B2AFA186F4E35BDD65`
- NSIS prepackaged setup SHA-256: `4C1CACB744669E1601CAE70154CBAB6577A43126651454A0ACBAA170C48AC7D1`

These are single measured samples on one host, not medians over a multi-run randomized benchmark. Payload composition, disk cache, AV scanning and concurrent host load affect timings.

## Installation / upgrade compatibility blockers

Do **not** change the `bun run installer:dev` default based only on these numbers.

1. **Install identity and update protocol.** OpenFork's existing NSIS package owns `ai.openfork.desktop.dev`, shortcut/registry identity, one-click uninstall lifecycle and `electron-updater` packaging. Velopack has its own `current/`, `Update.exe`, `sq.version`, feed and startup-hook contract; `--skipVeloAppCheck` does not implement it. Bach has its own HKCU installer identity, update feed and uninstall registration, although its current configuration supports explicit `[[migrate]]` from NSIS. Neither is a drop-in replacement.
2. **Current Dev updater is presently disabled** (`UPDATER_ENABLED = false` in `packages/desktop/src/main/constants.ts`), so absence of `app-update.yml` is not currently a live Dev auto-update failure. Nonetheless, it is a real difference that invalidates claims of future equivalence. The main process already contains `electron-updater` lifecycle and `quitAndInstall` code for later policy changes.
3. **Parallel installations are risky.** The test installer ID does not change the Electron executable's compiled Dev channel or user-data identity; two copies may contend for identical sidecar, session and database state. Do not use an experimental setup to install alongside the active OpenFork Dev.
4. **Bach maturity.** At the time of the review its public repository had approximately 2 stars / 0 forks despite several hundred commits. Build success and internal verification do not establish installer/update security, migration reliability or Windows policy compatibility.
5. **Real installation not tested.** A clean Windows VM/Sandbox is needed for install/uninstall, shortcut AppUserModelID, protocol registration, user-data preservation, active process/file locks, elevation, file rollback, upgrade from currently installed NSIS, signing and Windows Defender behavior.

## Engineering decision

- **Keep NSIS as the active/default installer for now.** Retain the established `bun run installer:dev` command, OXP verification and NSIS update semantics.
- **Bach normal** is the best experimental candidate for _genuine_ speed. Consider an explicit, separate `experimental` builder (not a replacement distribution or automatic migration) only with a separate app identity and controlled user-data state.
- **Velopack** is the more mature alternative if long-term update protocol migration is desirable; it has a substantial size cost on this exact fixture and requires startup/updater integration. It is not automatically the best latency choice.
- Next practical gate: a disposable Windows environment that installs/upgrades the exact same version family, exercises IPC/OXP, checks uninstall/rollback, and verifies **zero loss of existing user data or update identity**. Only then consider a controlled opt-in pilot.
- Other performance opportunity: reduce the **24.4-second Electron application assembly** through independently verified dependency/ASAR reuse, without editing ASAR under an executable whose integrity descriptor must match. The 5.8-second installer stage is no longer the main bottleneck in the experimental path.

## Additional NSIS-native optimization (2026-11-18)

Follow-up testing examined `electron-builder` v26's **Dev-only** NSIS mode when `nsis.differentialPackage=false`. It **preserves the NSIS installer engine and application/uninstall identity**, unlike Bach/Velopack; the trade-off is package size and loss of differential update payload optimization. The Dev app's in-app updater is currently disabled.

Results on the **same 267-file / 924,357,447-byte** immutable `--prepackaged` fixture:

| NSIS variant                               | Generation time |       EXE size | Result                                               |
| ------------------------------------------ | --------------: | -------------: | ---------------------------------------------------- |
| Existing differential, `compression=store` |        39.385 s |     216.74 MiB | Baseline                                             |
| **No differential, `compression=store`**   |    **11.547 s** | **882.64 MiB** | Passed                                               |
| No differential, ZIP, `compression=store`  |        51.311 s |     882.39 MiB | Passed; not an improvement                           |
| No differential, `compression=normal`      |  Exceeded 220 s |            n/a | **Cancelled as non-competitive**, no usable artifact |

The critical detail is that **disabling differential packaging while retaining `store` produces a roughly uncompressed 883-MiB executable**, rather than an implausible 11-second compact installer. ZIP is not a shortcut for this 882-MiB input. No source or release configuration was modified during the benchmark.

The new explicit `bun run installer:dev:rapid` workflow applies `-c.compression=store -c.nsis.differentialPackage=false` in the local Dev builder only, records the mode in provenance, and uses a **separate cache fingerprint and artifact filename**. Ordinary `installer:dev` remains compact; CI and signed-release packaging remain unchanged. Running an existing NSIS installation through the **rapid NSIS** executable keeps the installer family and app identity; this is the recommended compatible speed option, provided the larger local artifact size is acceptable.

The measured rapid benchmark executable is stored at `W:\Dev\OpenForkBuilds\experiments\installer-engines-20261117\nsis-fast-no-diff\openfork-desktop-win-x64.exe`, SHA-256 `38B3712FCDBE6C5E5CEF278A1B3C1893EA8FA1F51D16C3757B58E5E9F6F5E706`. It is a controlled **prepackaged-input benchmark**, not a new build of the latest dirty source. The one-command `installer:dev:rapid` does build and package current source.

## Reproduction guidance

The precise external tool and source paths, config variants and hashes are retained under the host's experiment directory. All pack commands used immutable `win-unpacked` input and experimental identities. No PowerShell `irm | iex`, globally installed npm CLI, app installation, registry edit or process shutdown was performed.

## Reproducible, source-verified runner added to OpenFork

The benchmark is now an **explicit, opt-in** command, separate from the normal NSIS builder. It accepts an already assembled `win-unpacked` directory, uses only independently staged tool executables, and saves uniquely named benchmark directories with captured stdout/stderr, source content hashes, package hashes and results:

```powershell
bun run installer:benchmark -- `
  --input "W:\Dev\OpenForkBuilds\benchmarks\nsis-store-20261117\win-unpacked" `
  --out "W:\Dev\OpenForkBuilds\experiments\installer-engines-20261117\repro" `
  --bach "W:\Dev\OpenForkBuilds\experiments\installer-engines-20261117\bach-target\release\bach.exe" `
  --vpk "W:\Dev\OpenForkBuilds\experiments\installer-engines-20261117\tools\vpk\vpk.exe" `
  --engines "bach,velopack,nsis" --bach-compression normal
```

The wrapper resides in `packages/desktop/scripts/benchmark-installer-engines.ts`; independent Velopack archive SHA-256 parity verification is implemented by `packages/desktop/scripts/verify-velopack-benchmark.ps1`. Use `--plan` to verify arguments and inspect intended outputs without running engines. For small scoped experiments, pass `--engines bach`, `--engines velopack` or `--engines nsis` alone.

A second reproducibility run **completed successfully**: Bach normal 6.033 seconds for 267/267 files (8.0 seconds when including its check/verify/inspect steps), Velopack packaging 17.952 seconds plus 12.803 seconds of independent source-to-nupkg SHA-256 parity verification, and prepackaged NSIS 39.385 seconds. The new tool saved a separate JSON evidence file and all engine stdout/stderr for each successful run. The discrepancy in wall-clock packaging measurements across runs is expected; the key ordering and relative magnitude were consistent.

One fail-closed negative case was observed: passing a colon inside Velopack's benchmark `packTitle` produced an unexpected zero-byte `lib/app/DO NOT INSTALL` entry, rejected by the independent parity verifier. The title was corrected to a filename-safe string and a fresh rerun passed all checks. This confirms the parity check actually rejects unexpected package contents instead of unconditionally asserting success.

The normal user build remains **`bun run installer:dev` (NSIS)**. This benchmark command never installs packages, alters registry state, replaces app release feeds, or changes the default packaging provider.

Related official documentation:

- https://docs.velopack.io/getting-started/javascript
- https://docs.velopack.io/packaging/operating-systems/windows
- https://docs.velopack.io/integrating/overview
- https://github.com/usebach/bach
- https://www.electron.build/docs/cli/
