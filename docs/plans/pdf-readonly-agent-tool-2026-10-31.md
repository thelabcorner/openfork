# Read-only PDF capability — agent-first implementation plan (2026-10-31)

## Purpose

A **single lazy `pdf` tool** for OpenFork native Sessions/Code and explicit read-authorized OXP/OFXP roots. Answer questions from PDFs with **page-grounded text, source identity, navigable excerpts, bounded multi-term search, and a clear image-only/OCR-needed signal**. Explicit non-goals: author, edit, modify, annotate, fill, merge, convert or overwrite PDF documents. `read` and `download` remain separate capabilities.

## Sources consulted

Root/package `AGENTS.md`, `docs/map/README.md`, `docs/architecture/tool-surface-parity.md`, `.agents/skills/agent-experience/SKILL.md` v1.1.0, the actual V1 `ToolRegistry`, OXP capability broker and OFXP augmentation dispatcher, and OpenAI PDF skill read/review and extract guidance. No named `code-planning` skill was present under the available repository/user skill roots; this plan follows the codebase architecture, test and release-gate requirements rather than falsely claiming it was loaded.

## AX journey and invariants

- Intent `What does section 4 conclude?` → `pdf.inspect` (metadata + page count), `pdf.search` (`queries:["conclusion","section 4"]`), `pdf.read` (page 1-based, excerpt window), claim and verify text against real page.
- Intent `find the exact equation/table in a PDF` → bounded literal search gives page and context; PDF text extraction is **not** visual truth for equations/tables/figures. Use a separate render/view/visual inspection flow when exact visual interpretation matters.
- Intent `scan a 900-page manual` → `search` scans max 250 pages per call, returns `continuation.page/skipHits` (including remaining same-page matches); never truncates invisibly or floods context.
- Intent `summary of pages 14–16` → `read` max four pages with per-page character offsets and `continuation.page/offset`; preserve page boundaries.
- Intent `read a scanned PDF` → report `noExtractableText` and `possibleOCR` on pages without a text layer; **never claim OCR occurred or that the page is definitely scanned**. Future OCR/render actions require bounded processors and tests.
- Security: authoritative PDF reader accepts **already authorized local file paths only**, no URL fetch and no side effects. Validate magic, size and single-descriptor source identity; import a patched PDF.js build only on invocation and use the headless text/outline APIs (the PDF.js v6 API does not accept the older scripting/eval init options). OXP/OFXP independently approve root and path before calling, revalidate before output. No session impersonation, remote PDF re-export or source modification.

## Owner and surfaces

| Surface                                    | Owner/route                                                       | Gate                                                   |
| ------------------------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------ |
| Shared domain                              | `packages/opencode/src/pdf/reader.ts`                             | Pure file read via PDF.js; no PDF writes or subprocess |
| Native chat/worker + `@tool` + ACP Session | V1 lazy `PdfTool` in `ToolRegistry`                               | Native read permission + external-path permission      |
| Code Mode                                  | Native capability discovery/execute gateway                       | Existing native invocation permission                  |
| OXP                                        | `OxpPdf` external adapter through capability broker               | Independent approved root + read grant                 |
| OFXP                                       | `OfxpPdfCapability` through peer augmentation dispatcher          | Read-scoped approved peer root + egress revalidation   |
| MCP                                        | Native Session gateway, and separately authorized OXP MCP service | No blanket external re-export                          |

## Order, gates and status

1. [x] Inspect actual codebase architecture, AGENTS and AX requirements.
2. [x] Review read-only OpenAI PDF skill; research current PDF.js security/API (v6.4.299 patched for CVE-2026-16633).
3. [x] Shared bounded reader + real two-page PDF fixtures (selectable-text and no-text page), outline, Unicode-offset-safe literal search, same-page continuation, invalid file and cancellation.
4. [x] V1 lazy registered tool with actual native Session read-permission test and registry discovery.
5. [x] OXP authorized adapter + decoder and approved-root/denied-edit/revocation integration test.
6. [x] OFXP peer dispatcher contract, read-only grant/path escape/revocation negative tests.
7. [x] Regenerate exact native/OXP surface matrix from source; targeted matrix/registry/read/permission tests and package TypeScript check pass.
8. [ ] Re-run the full repository-wide parity verifier after its earlier run caught an outdated expected tool list (now repaired), and resolve or isolate remaining unrelated environment/test failures. A scoped green result is not a global certification.
9. [x] Implement read-only `render` in the existing lazy PDF tool: PDF.js+native canvas, PNG/JPEG, up to two pages or a single crop, identity-preserving metadata, no OCR, bounded image size/pixels and per-page cancellation/deadline.
10. [x] Actual rendered image delivery through native Session/lazy broker image attachments, OXP MCP image content, and OFXP's explicit one-image inline media limit. Regression tests use real PDF page pixels and a raster-only PDF rather than mock images.
11. [ ] Validate actual packaged CLI/Electron sidecar PDF.js font/CMap assets and canvas native bindings, real-provider vision model ingestion, live existing-session/peer/OXP smoke, and adversarial PDF fuzz/performance gates. These are not certified by source-level tests.
