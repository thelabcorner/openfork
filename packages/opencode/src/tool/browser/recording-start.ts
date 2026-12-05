import { Effect, Schema } from "effect"
import * as Tool from "../tool"
import { BrokerClient } from "@/browser/broker-client"
import { DEFAULT_TIMEOUT_MS, FAMILY, OperationInput, permissionPattern } from "@/browser/shared"

export const Parameters = OperationInput.recording_start

export const BrowserRecordingStartTool = Tool.define(
  "browser_recording_start",
  Effect.gen(function* () {
    const broker = yield* BrokerClient.Service
    return {
      description:
        "Record the owned embedded browser tab. Specify tabId to pin the exact tab. Default format=jpeg-sequence yields an HTML preview of JPEG frames; explicit format=webm creates playable muted VP8/WebM ONLY when a compatible local FFmpeg/libvpx executable is available, otherwise fails before capture. GIF and audio recording are not implemented. The installed Chrome extension's continuous recording is not implemented. Fixed nominal WebM frame rate is 12 fps, so irregular capture timing is not preserved. Limits: 1-60 seconds, 64KiB-25MiB. Call browser_recording_stop with the same tabId.",
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          yield* ctx.ask({
            permission: FAMILY.recording_start,
            patterns: [permissionPattern("recording_start")],
            always: ["*"],
            metadata: { tool: "browser_recording_start", format: params.format, includeAudio: params.includeAudio },
          })
          const { result, requestId, elapsedMs } = yield* broker.run({
            sessionID: ctx.sessionID,
            messageID: ctx.messageID,
            toolCallID: ctx.callID,
            operation: "recording_start",
            input: params,
            timeoutMs: DEFAULT_TIMEOUT_MS.recording_start,
            abort: ctx.abort,
          })
          const recording = result.recording
          return {
            title: "Started browser recording",
            output: `recording ${recording.recordingId} (${recording.format}) on tab ${recording.tabId} since ${new Date(recording.startedAt).toISOString()}`,
            metadata: { op: "recording_start", requestId, elapsedMs, recordingId: recording.recordingId },
          }
        }).pipe(Effect.orDie),
    }
  }),
)
