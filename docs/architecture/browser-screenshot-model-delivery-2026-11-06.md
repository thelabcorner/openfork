# Browser screenshot model delivery — 2026-11-06

## Incident

A browser capture was visibly rendered in a tool card, while an agent receiving the result concluded it had only been sent the text `captured image/png` and speculated that the screenshot might arrive as a separate user upload. The native V1 `browser_screenshot` executor was returning its image exclusively as base64 in `metadata.data`, with no `attachments` entry. Metadata is not a model-vision input.

## Ownership and correction

The authoritative pixel producer remains the Desktop BrowserHostBroker (CDP capture). The existing `BrowserScreenshotTool` owns the native tool projection. Its screenshot result now has:

- **Model output:** bounded text containing MIME and dimensions.
- **Model media:** exactly one `FilePart` attachment with its actual returned MIME and a `data:<mime>;base64,<pixels>` URL.
- **Metadata:** request/elapsed time, MIME, dimensions and capture time, **not** a duplicate pixel payload.
- **Instruction:** image belongs to this tool result, not an eventual new user message.

No new browser capability, grant, principal, tab ownership or privilege is introduced. The existing `browser.read` family permission for screenshots still gates pixel capture before the broker dispatch. The return shape is compatible with `SessionTools` file-part admission, the V1 Session processor, the Claude runtime tool-result image projection, and the lazy `browser` operation gateway, which preserves delegated attachments.

The external OXP browser adapter already emits `mediaContent: [{type:"image", mimeType, data}]` (not base64 text/structured metadata), and `OxpServer.toolResult` converts that to an MCP image block. That existing path is **separate from** native Session screenshot delivery. A ChatGPT MCP client must expose MCP image blocks to its model; visual rendering in a client does not, by itself, prove model vision delivery.

## Surface-by-surface execution matrix

| Surface | Execution path | Media projection | Status / proof |
| --- | --- | --- | --- |
| Native V1 chat / worker Session | `BrowserScreenshotTool` via `SessionTools` | `FilePart` attachment | Executable; screenshot-tool PNG/JPEG tests and V1 SessionTools attachment path |
| Lazy native `browser` operation | `BrowserTool` → screenshot delegate | Preserves `result.attachments` | Same owner; source-verified propagation; live broker test pending |
| Claude subscription runtime | V1 tool result → SDK MCP/tool-result encoder | Inline `image` content | Executable; `test/claude/runtime-path.test.ts` image tool-result continuation |
| Other supported native image-capable model routes | Native tool result → model-specific media projection | Provider-specific image tool result | Existing media-tool protocol coverage; browser-specific live verification pending |
| ACP Session client | Native Session tool state → ACP tool-call content | `imageContents(attachments)` | Existing adapter path; live ACP screenshot check pending |
| OXP (ChatGPT, direct external principal) | BrowserHostBroker → `OxpBrowser` → `OxpServer.toolResult` | MCP `image` block | Executable contract; `test/oxp/browser.test.ts` and `test/oxp/server.test.ts` |
| OFXP / other external peers | Explicit peer/browser authority only | Not newly exported by this change | No implicit external Session/browser authorization |
| Outbound MCP or host Code Mode | Own authorized dispatcher, no automatic browser re-export | Preserve returned media when supported | No new export/registration; no claim of new external authority |

## Regression gates

- `bun test test/browser/screenshot-image-delivery.test.ts` (from `packages/opencode`): both PNG and JPEG results contain exactly one image attachment, no base64 in text/metadata, and denied permission never dispatches capture.
- `bun test test/oxp/browser.test.ts`: OXP screenshot remains MCP image content.
- `bun test test/claude/runtime-path.test.ts`: image in tool result reaches the continuing Claude SDK turn.
- `bun test test/browser/browser-shared.test.ts`: browser permission/schema behavior.
- `bun run typecheck` from `packages/opencode`.

## Live verification still required

After rebuilding/restarting the affected Desktop sidecar, capture a small PNG and JPEG from a real browser tab. Inspect the **actual provider input** or ask the vision-capable model to report a visible screenshot-only detail absent from the DOM snapshot. Confirm no fabricated user turn is created and screenshot pixels are not stored twice. Separately, verify an OXP-to-ChatGPT client actually delivers its existing MCP `image` block to the model rather than rendering it only in the tool UI; the local OXP test suite cannot certify that external host behavior when no Desktop browser host is connected.
