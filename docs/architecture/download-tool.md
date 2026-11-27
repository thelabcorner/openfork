# Native lazy `download`: binary artifact acquisition

## Status (2026-10-30)

Source implementation on the canonical `main` checkout. This is not evidence that the already-running OXP sidecar or a remote OFXP peer has refreshed its runtime. No archive extraction, executable installation, file-dialog interaction, or persistent transfer-resume ledger is implemented.

## Ownership and discovery

- V1 `src/tool/registry.ts` registers `@download` as a native builtin; `src/tool/exposure.ts` sets its lazy policy. Native chat/worker Sessions and their ACP/Code gateway use the real Session's tool inventory, not fabricated `Tool.Context`s.
- OXP `src/oxp/capability.ts` provides a **brokered, lazy** `download` descriptor, discoverable via `capability.list`, described on demand, executed with the broker's contract. It is **not** added to the always-on MCP tool manifest.
- OFXP `src/ofxp/capability.ts` declares and dispatches an independently authorized peer `download` augmentation. `src/exchange/tool-coverage.ts` records its parity target; coverage declaration itself is not execution proof.
- Shared byte-transfer semantics live in `src/download/transfer.ts`; the V1 Session, OXP external principal, and OFXP peer each apply their own entry-point authorization and filesystem ownership.

## Common contract

```json
{"url":"https://example.com/assets/file.bin","destination":"assets/file.bin","expectedSha256":"<optional 64 hex>","maxBytes":10485760,"timeoutMs":120000}
```

- Destination is an **explicit file path**, and its parent must exist. Native relative paths resolve beneath the Session directory. OXP additionally requires `rootID`, and OFXP requires its peer root. All three reject existing destinations; the current version does not implement destination auto-naming or overwrites.
- Bytes stream with backpressure to a staging file, with a maximum of 512 MiB by default and hard limit 2 GiB. Success requires an HTTP 200, complete transfer, size validation when a length was supplied, SHA-256 calculation, optional expected-hash match, admission revalidation, and final no-clobber publication. A computed digest alone is **not** proof of upstream authenticity.
- The public-network policy currently permits **HTTP(S) over exclusively public IPv4 only**. Raw private/reserved IPs, local hosts, IPv6 literals, embedded URL credentials, unsafe redirect targets, and HTTPS-to-HTTP downgrade are rejected. DNS is resolved by a guarded callback for the connection. Redirect count is bounded.
- OXP requires `integrations` for `integration.download` and `write` for `download.write`; both are checked again before publication. OFXP uses independent peer grants plus a durable per-invocation commit claim/receipt. Neither acquires native Session credentials.
- No re-entrant shell, webfetch-to-binary conversion, full-response buffering in model context, or automatic decompression/execution is involved.

## Verification and evidence boundary

- Shared transfer tests: `bun test test/tool/download.test.ts` from `packages/opencode`, including binary fidelity, hash mismatch, no clobber, size limits, destination revocation, and network-address denial.
- OXP discovery/parity: `bun test test/oxp/capability.test.ts test/oxp/tool-parity-matrix.test.ts` and `bun packages/opencode/script/verify-oxp-native-parity.ts --quick`.
- OFXP catalog and dispatch: `bun test test/ofxp/capability.test.ts`.
- Typecheck: `bun run typecheck` in `packages/opencode`.

Source-level and mocked-transfer tests **do not** certify deployed OXP/OFXP/ACP/MCP parity. Before asserting production readiness, run live authenticated OXP and paired-peer downloads with independent authorization denial/revocation, source-to-artifact byte checks, cancellation and redirect tests, Windows/Linux root-confinement tests, and dispatcher-backed native Session/ACP/Code invocation tests. Transfer continuity across process restarts is explicitly outside this implementation and should not be claimed.

## Next candidates

Verified resumable transfers (HTTP Range + strong validators and a durable operation ledger), collision policy extensions, optional server filename resolution, authenticated release downloads through caller-owned providers, and additional IPv6 address-policy support can be layered onto the same lazy identity without introducing permanent provider tools.
