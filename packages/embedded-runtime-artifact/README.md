# `@opencode-ai/embedded-runtime-artifact`

Fork-owned delivery surface for the **embedded OpenFork runtime** described in
`presGEN_v2/agent-docs/planning/PRESGEN_OPENFORK_DUAL_RUNTIME_CANONICAL_SPEC_2026-10-03.md` §11.

This package owns the **artifact**, not the runtime API:

| Concern                                                                  | Owner                               |
| ------------------------------------------------------------------------ | ----------------------------------- |
| `spawnRuntime()` / `stopRuntime()`, protocol types, health helpers       | `@openfork/electron-runtime` (DR09) |
| Bundle + manifest + platform/arch + native/WASM packaging + verification | this package (DR10)                 |

A consuming host (PresGen Desktop) should read the manifest, resolve
`entrypoint` relative to the artifact root, and spawn that file. It must not
import OpenFork Desktop paths or user-data state.

## Artifact layout

```text
openfork-runtime/
  openfork-runtime.manifest.json   # EMBEDDED_RUNTIME_MANIFEST_FILE
  sidecar/sidecar.js               # entrypoint (role: entrypoint)
  server/node.js                   # server bundle (role: server)
  server/compress-worker.js        # role: worker
  server/decompress-worker.js      # role: worker
  wasm/*.wasm                      # role: wasm
  native/node-pty/**               # role: native (includes .node/.dll/.exe)
  native/watcher/**                # role: native
```

When explicitly enabled with `OPENFORK_EMBEDDED_RUNTIME_PACKAGING=1` in a
beta/prod build, the whole directory is shipped through electron-builder `extraResources`
(`to: "openfork-runtime/"`), so it lands in the install tree **outside
`app.asar`** and resolves at `process.resourcesPath`-relative
`openfork-runtime/openfork-runtime.manifest.json`.

## Manifest schema (schemaVersion 1)

```jsonc
{
  "schemaVersion": 1,
  "artifactKind": "openfork-embedded-runtime",
  "runtime": {
    "runtimeBuild": "1.18.34", // opaque build identity token
    "runtimeVersion": "1.18.34", // product version
    "protocolVersion": 1, // sidecar protocol revision
    "channel": "dev", // dev | beta | prod
  },
  "target": { "platform": "win32", "arch": "x64" },
  "entrypoint": "sidecar/sidecar.js",
  "entrypointSha256": "<64 hex>",
  "serverBundle": "server/node.js", // or null when inlined into the entrypoint
  "checksumAlgorithm": "sha256",
  "contentSha256": "<64 hex>",
  "capabilities": ["local.events.v1", "local.permissions.v1", "local.presgen-tools.v1", "local.sessions"],
  "files": [{ "path": "native/pty.node", "sizeBytes": 312320, "sha256": "<64 hex>", "role": "native" }],
}
```

### Platform/arch semantics

`target.platform ∈ {darwin, linux, win32}` matches Node's `process.platform`.
`target.arch ∈ {x64, arm64}` matches Node's `process.arch`. Verification **fails
closed** on any mismatch: there is no cross-arch fallback, because the artifact
ships a prebuilt native addon and a host-built server bundle. `ia32`/`arm`
Windows targets are deliberately **not** in the vocabulary.

### Checksum semantics

- **`checksumAlgorithm` is sha256-only.** Any other value is rejected with
  `checksum-algorithm-unsupported`. Accepting a second algorithm later would let
  a verifier that cannot compute the stronger digest silently degrade.
- **`contentSha256`** is a canonical digest over `files[]`, fully specified so an
  independent verifier never has to infer an encoding:
  1. sort entries ascending by the **UTF-8 byte sequence** of `path` (byte order,
     never locale collation);
  2. append, per entry, the UTF-8 bytes
     `path + "\0" + sha256 + "\0" + sizeBytes + "\n"`;
  3. `contentSha256` = lowercase hex SHA-256 of the concatenation.

  NUL is the separator because it cannot occur in a validated artifact-relative
  path, so the pre-image is unambiguously decodable.

- **`files[].sha256`** covers the file's raw bytes. `entrypointSha256` must equal
  `files[entrypoint].sha256`, so a manifest cannot advertise one entrypoint
  digest over a different tree.
- **`role` is deliberately outside `contentSha256`.** It is descriptive metadata
  and is enforced by the role/entrypoint invariants instead, so a role edit is
  reported as a role error rather than an opaque digest mismatch.

### Fail-closed rules

Every one of these throws `EmbeddedRuntimeArtifactError` with a stable `code`:

| Code                                          | Trigger                                                                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `manifest-unsupported-schema`                 | `schemaVersion` present but not `1`                                                                                                   |
| `manifest-invalid`                            | unknown/missing field anywhere, unsorted or duplicated `files`/`capabilities`, bad token, wrong `protocolVersion`/`channel`, non-JSON |
| `unsafe-path`                                 | absolute, drive-letter, `..`, `.`, empty segment, backslash, NUL, trailing dot/space segment                                          |
| `platform-mismatch`                           | `target` differs from host, or host outside the vocabulary                                                                            |
| `checksum-algorithm-unsupported`              | any algorithm other than `sha256`                                                                                                     |
| `unknown-capability` / `unknown-file-role`    | value outside the closed vocabularies                                                                                                 |
| `entrypoint-mismatch`                         | `entrypoint`/`serverBundle` not in `files`, wrong role, or `entrypointSha256` disagreeing                                             |
| `content-digest-mismatch`                     | recomputed canonical digest differs                                                                                                   |
| `file-digest-mismatch` / `file-size-mismatch` | declared bytes differ                                                                                                                 |
| `missing-file` / `undeclared-file`            | tree disagrees with `files[]` in either direction                                                                                     |
| `unsupported-entry`                           | symlink, device, socket, or FIFO inside the artifact                                                                                  |

Unknown **fields** fail closed as well as unknown values: a future producer that
adds a field must bump `schemaVersion`, so existing verifiers stop rather than
ignoring a field whose absence changes meaning.

## Host consumption

```ts
import { resolveHostTarget, verifyEmbeddedRuntimeArtifact } from "@opencode-ai/embedded-runtime-artifact"

const result = await verifyEmbeddedRuntimeArtifact(path.join(resourcesPath, "openfork-runtime"), {
  host: resolveHostTarget(process.platform, process.arch),
})
// result.manifest.entrypoint === "sidecar/sidecar.js"
// result.entrypointAbsolutePath is the absolute file to spawn
```

`verifyEmbeddedRuntimeArtifact` re-reads and re-hashes every declared file. A
host that wants checksums but not the full tree walk can use
`parseEmbeddedRuntimeManifest` + `assertManifestSelfConsistent` +
`assertManifestTargetsHost` instead.

## Build and verify

```bash
# from packages/desktop, after `bun run build` (electron-vite) has produced out/main
bun run build:embedded-runtime
# verify a packaged install tree
bun run verify:embedded-runtime-package dist
```

`build-embedded-runtime-artifact.ts` packages the desktop sidecar entry, the
OpenFork node server bundle, its worker bundles, every `*.wasm`, and the
platform-native `@lydell/node-pty-*` / `@parcel/watcher-*` trees. It **fails
closed** when a required source or a native dependency is missing, rather than
shipping a runtime whose PTY/watcher support silently breaks.

Deliberate exclusions: `*.map` source maps (large, no embedder license need) and
`.build-stamp` / `.oxp-runtime-refresh.lock` (build-transaction state; shipping
the lock could make another process believe a build is live).
