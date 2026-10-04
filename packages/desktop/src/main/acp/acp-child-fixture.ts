/**
 * Deterministic fake ACP child, for tests only.
 *
 * This models the child's TRANSPORT, not ACP. It has no idea what `initialize`
 * or `prompt` mean; it moves bytes and replies on cue, so a test can drive
 * framing and lifecycle edge cases that a real child would be unreliable for.
 *
 * It deliberately reproduces the awkward cases rather than the happy path:
 *
 * - `fragmented` splits one reply byte-range at a time, proving incremental
 *   parsing. A parser that only works on whole lines passes the happy path and
 *   fails here.
 * - `coalesced` packs several frames into one chunk, including a split frame at
 *   the end, proving the buffer does not lose or reorder anything.
 * - `malformed` emits a non-JSON line.
 * - `oversized` emits a payload past the frame cap.
 * - `duplicateId` answers one id twice, which must be reported rather than
 *   silently ignored.
 * - `unknownId` answers an id nobody sent.
 * - `lateAfterCancel` answers an id that was already cancelled or timed out.
 * - `exit` ends the child abruptly, which must propagate as a distinct reason
 *   from an orderly close.
 * - `clientRequest` sends an agent-to-client request, which is legal ACP and
 *   must not be mistaken for a malformed response.
 * - `stderrNoise` writes text that would be a protocol frame if it were ever fed
 *   to the decoder, proving the separation holds.
 */

export type FakeChildScript =
  | { kind: "fragmented"; frame: unknown; chunkBytes: number }
  | { kind: "coalesced"; frames: unknown[] }
  | { kind: "malformed"; line: string }
  | { kind: "oversized"; frame: unknown; padTo: number }
  | { kind: "duplicateId"; id: string | number; result: unknown; count: number }
  | { kind: "unknownId"; id: string | number; result: unknown }
  | { kind: "lateAfterCancel"; id: string | number; result: unknown }
  | { kind: "clientRequest"; id: string | number; method: string; params?: unknown }
  | { kind: "sessionUpdate"; sessionId: string; variant: string; extra?: Record<string, unknown> }
  | { kind: "sessionUpdateFlood"; sessionId: string; variant: string; count: number }
  | { kind: "elicitation"; id: string | number; message: string }
  | { kind: "stderrNoise"; text: string }
  | { kind: "exit"; code?: number | null; signal?: string | null }

export type FakeChild = {
  /** Lines the host sent to the child, in order. */
  readonly sent: string[]
  /** Run one scripted action. Returns the bytes the child emitted on stdout. */
  emit(script: FakeChildScript): string
  /** Bytes the child would write to stderr for a script. */
  emitStderr(script: FakeChildScript): string
}

/**
 * Renders a scripted action into the exact stdout bytes a child would write.
 * Deterministic: no timers, no randomness, no scheduling.
 */
export function createFakeAcpChild(): FakeChild {
  const sent: string[] = []

  return {
    sent,
    emit(script: FakeChildScript): string {
      switch (script.kind) {
        case "fragmented": {
          const line = `${JSON.stringify(script.frame)}\n`
          const chunks: string[] = []
          for (let i = 0; i < line.length; i += Math.max(1, script.chunkBytes)) {
            chunks.push(line.slice(i, i + Math.max(1, script.chunkBytes)))
          }
          return chunks.join("")
        }
        case "coalesced":
          return `${script.frames.map((frame) => JSON.stringify(frame)).join("\n")}\n`
        case "malformed":
          return `${script.line}\n`
        case "oversized": {
          const base = script.frame as Record<string, unknown>
          // Pad INSIDE `result`, because that is what the per-result budget
          // measures. Padding the envelope's top level would produce a large
          // frame carrying a small result and prove nothing.
          return `${JSON.stringify({ ...base, result: { ...(base.result as object), pad: "x".repeat(script.padTo) } })}\n`
        }
        case "duplicateId":
        case "unknownId":
        case "lateAfterCancel": {
          const times = script.kind === "duplicateId" ? script.count : 1
          return `${Array.from({ length: times }, () => JSON.stringify({ jsonrpc: "2.0", id: script.id, result: script.result })).join("\n")}\n`
        }
        case "clientRequest": {
          const frame: Record<string, unknown> = { jsonrpc: "2.0", id: script.id, method: script.method }
          if (script.params !== undefined) frame.params = script.params
          return `${JSON.stringify(frame)}\n`
        }
        case "sessionUpdate": {
          return `${JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: script.sessionId,
              // Spreading `undefined` is legal and yields nothing, so no fallback
              // object is needed — and an empty fallback in a spread is a lint
              // error that exists precisely because it reads as intent.
              update: { sessionUpdate: script.variant, ...script.extra },
            },
          })}\n`
        }
        case "sessionUpdateFlood": {
          return `${Array.from({ length: script.count }, (_, i) =>
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: script.sessionId,
                update: { sessionUpdate: script.variant, seq: i, content: { type: "text", text: `chunk-${i}` } },
              },
            }),
          ).join("\n")}\n`
        }
        case "elicitation": {
          return `${JSON.stringify({
            jsonrpc: "2.0",
            id: script.id,
            method: "elicitation/create",
            params: { message: script.message },
          })}\n`
        }
        case "stderrNoise":
          return script.text
        case "exit":
          return ""
      }
    },
    emitStderr(script: FakeChildScript): string {
      return script.kind === "stderrNoise" ? script.text : ""
    },
  }
}

/** Convenience: the frame a well-behaved child sends for a successful reply. */
export function replyFrame(id: string | number, result: unknown) {
  return { jsonrpc: "2.0", id, result } as const
}

/** Convenience: the frame a well-behaved child sends for a failed reply. */
export function errorFrame(id: string | number, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } } as const
}

/** A recorder transport whose stream close and exit are observable. */
export function createFakeTransport() {
  const lines: string[] = []
  let closeCount = 0
  return {
    lines,
    closeCount: () => closeCount,
    transport: {
      send(line: string) {
        lines.push(line)
      },
      close() {
        closeCount++
      },
    },
  }
}
