# Read-only PDF retrieval — OpenFork Agent Experience / parity ledger

**Owner:** `packages/opencode/src/pdf/reader.ts`

**Date:** 2026-10-31

**Branch:** existing `main`, preserve all concurrent uncommitted work.

**Dependencies:** `pdfjs-dist@6.4.299` and `@napi-rs/canvas@1.0.13` (pinned, dynamically loaded only at PDF execution/render).

## Scope

The dedicated lazy `pdf` tool is **read-only**: no PDF authoring, filling, editing, annotation, splitting, conversion, disk writes, external subprocesses, network access, document Javascript, or Session impersonation. Remote PDFs must first be downloaded through the independently authorized `download` tool. This is an **agent evidence-finding tool**, not a PDF compiler or WYSIWYG editor.

### Five read-only actions

| Action    | Purpose                                                                                                  | Output / continuation                                                                                                                           |
| --------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `inspect` | Establish SHA-256 source fingerprint, byte size, total pages, metadata and first 50 page labels          | Full result, with a warning about text-vs-visual fidelity                                                                                       |
| `outline` | Navigate PDF bookmarks and resolve destinations to real **1-based pages**                                | Default 80, up to 120 entries; `continuation.offset`; unresolved destinations clearly indicated                                                 |
| `search`  | Literal 1–8-phrase, Unicode-offset-correct, optionally case-sensitive query, bounded over document pages | 60 hits max, 250 pages/call, excerpts, per-hit `fingerprint:pN`; `continuation.page/skipHits` resumes on the **same page** when hit cap reached |
| `read`    | Retrieve page-scoped selectable text                                                                     | Four pages max, 18,000 returned characters; `continuation.page/offset` for continuation; text layer absent is flagged                           |
| `render`  | Rasterize selected PDF pages or one cropped region to real PNG/JPEG for multimodal interpretation        | Max two pages per local/OXP call; crop of one page; native images or MCP image content, never base64 inside text/structured metadata            |

Common `expectedFingerprint` rejects continuation of a changed PDF, avoiding stitched evidence from different source versions. The citation token is a provenance handle to display with a page number; **it is not a cryptographically signed citation or an automatically resolving URL**. No search hit is an authoritative interpretation of visual math, tables, charts, diagrams or reading order.

**Truthfulness:** `noExtractableText=true, renderRecommended=true` means no selectable text was found. A page could be blank, raster, or vector outlined; no OCR or claim that the page is necessarily a scan is made. Agents should use `pdf.render` to examine it visually. Source text extraction remains bounded to 512 KiB/page, with `textOverflow` marking incomplete extraction.

### Example native usage

```text
pdf { "action":"inspect", "path":"research/paper.pdf" }
pdf { "action":"outline", "path":"research/paper.pdf", "limit":60 }
pdf { "action":"search", "path":"research/paper.pdf", "queries":["XRD","crystal habit"], "maxHits":20, "expectedFingerprint":"<fingerprint from inspect>" }
pdf { "action":"read", "path":"research/paper.pdf", "page":13, "limit":12000, "expectedFingerprint":"<fingerprint from inspect>" }
pdf { "action":"render", "path":"research/paper.pdf", "page":13, "format":"png", "expectedFingerprint":"<fingerprint from inspect>" }
pdf { "action":"render", "path":"research/paper.pdf", "page":13, "format":"jpeg", "quality":80, "scale":2, "region":{"x":60,"y":90,"width":300,"height":200} }
```

For search continuation, copy **both** `page` and `skipHits` into the next call, preserving `queries`, `caseSensitive`, and `expectedFingerprint`. A cursor does not authorize a new root or grant; each call rechecks authority. For bookmarks, copy `offset`. For read, copy `page/offset`.

### Owners and surfaces

```text
Native Session/ACP Session/Code Mode
  → V1 ToolRegistry: pdf (lazy) → real Tool.Context + read permission
                                    ↘ shared PDF.js headless reader

OXP capability(pdf) → OxpAuthority(rootID, pdf.read) → egress revalidation ↗
OFXP peer(pdf) → peer grant(read)+root resolve → grant/root revalidation ↗
```

**Media delivery:** native V1 and Code/lazy `@tool` return `SessionV1.FilePart` image attachments; the existing model-message pipeline checks whether the selected model accepts images. Non-vision models cannot inspect the images and should use text tools or explicitly delegate interpretation to an authorized vision-capable agent. OXP emits actual MCP image content with separate structured page metadata. OFXP v1's two-megabyte frame cannot carry arbitrarily large images: it admits **one** inline image (max 1,300,000 base64 characters) per call and rehydrates it as native/OXP image content at the receiving adapter. Larger page renders fail explicitly with guidance to reduce scale or choose JPEG, rather than returning an unusable pointer. This is a reviewed OFXP transport-size exception, not universal two-page parity.

Files:

- `packages/opencode/src/pdf/reader.ts` — **one canonical algorithm and response**.
- `packages/opencode/src/tool/pdf.ts`, `pdf.txt` — native lazy tool and concise AX instructions.
- `packages/opencode/src/tool/{registry,exposure}.ts` — actual registered executable and lazy policy.
- `packages/opencode/src/oxp/{pdf,authority,capability,prose}.ts` — OXP approved-root adapter and lazy catalog.
- `packages/opencode/src/ofxp/{capability,augmentation/pdf}.ts` — peer read-only dispatcher/receipts.
- `packages/opencode/src/exchange/tool-coverage.ts` — native-to-external coverage contract.
- `packages/opencode/test/pdf/{fixture,reader.test}.ts`, `test/tool/pdf.test.ts`, `test/{oxp,ofxp}/capability.test.ts` — real PDF parser, native read, OXP and peer authorization fixtures.

OXP / OFXP never manufacture a native Session, borrow native filesystem authority, fetch URLs in the PDF reader, or reuse another connector's approved root. They independently authorize root/file reads and revalidate at egress. OFXP also verifies TLS-authenticated peer identity against the call provenance and denies writes even if a peer has a write grant.

### Limits / prioritization

| Boundary                         |                           Hard limit | Purpose                                  |
| -------------------------------- | -----------------------------------: | ---------------------------------------- |
| PDF source bytes                 |                               64 MiB | Bound memory/CPU input                   |
| Pages per document               |                                4,000 | Reject extreme page counts               |
| Text extraction per page         |                              512 KiB | Bounded page processing and text return  |
| Read response characters         |                               18,000 | Protect agent context                    |
| Read pages per call              |                                    4 | Explicit small-page traversal            |
| Search scan per call             |                            250 pages | Work/cancellation budget                 |
| Query phrases                    |              8, each ≤160 characters | Bounded search and schema                |
| Search hit count                 |                                   60 | Bounded output                           |
| Outline entries per call         |                                  120 | Bounded navigation with continuation     |
| Outline nesting processed        |                            12 levels | Mark `depthLimited` if incomplete        |
| Render pages per native/OXP call |                                    2 | Keep image/model transport bounded       |
| Render pixel budget per page     |                            2,400,000 | Prevent runaway canvas allocation        |
| Render data bytes per page       |                            2,500,000 | Fail explicitly on oversized images      |
| Render batch raw bytes           |                            3,000,000 | OXP media payload bound                  |
| OFXP inline render               | 1 image, 1,300,000 base64 characters | Stay below the OFXP 2 MiB frame cap      |
| Render scale and JPEG quality    |                         0.5–3; 40–95 | Expose predictable fidelity/cost options |

**Security note:** PDF.js is imported dynamically and used through headless `getDocument/getTextContent/getOutline/getPage/render` APIs only; PDF viewer scripting APIs and JavaScript actions are never invoked. The installed PDF.js TS API does not expose the older `isEvalSupported`/`enableScripting` options; do not imply they were successfully configured. The file is read from one already opened read-only descriptor, validated by PDF signature and bound by source bytes; this reduces stat/read identity races. Remaining hardening gate: test malicious PDFs, isolate pathological parser work, and implement stronger timeouts/CPU budgets.

### Agent Experience acceptance and verified evidence

Tested in source: selectable-text and real image-XObject-only PDFs; rendered PNG/JPEG signatures, bounded page/region images and **actual raster pixel colors**, PDF byte preservation, native lazy attachment delivery, OXP MCP media isolation and OFXP typed inline image results, plus prior bookmark/text/search/authorization regression tests. **The connected OXP host runtime cannot be assumed to auto-refresh; successful source tests do not prove this code has been deployed into its current process.**

Not yet certified: real-provider vision ingestion, live OXP connector, live OFXP remote peer transport, full ACP and MCP invocation/receipt behavior, encrypted/password PDFs, pathological page timeout sandbox, full fuzz corpus, 1000-page performance and cross-platform packaged native-canvas deployments. OCR is an intentional **non-goal**; vision-model visual understanding is separate from deterministic text extraction.

### Sources

- OpenFork `AGENTS.md` and package/tool subtree guidance; `.agents/skills/agent-experience/SKILL.md` v1.1.0; `docs/architecture/{tool-surface-parity,oxp-native-tool-parity}.md`.
- OpenAI installed PDF skill: `/home/oai/skills/pdfs/SKILL.md`, tasks `read_review.md` and `extract.md`. Inspiration only—not copied verbatim.
- Mozilla PDF.js API and July 2026 advisory (CVE-2026-16633): https://mozilla.github.io/pdf.js/getting_started/ ; https://github.com/advisories/GHSA-hq66-cqwq-w95j
