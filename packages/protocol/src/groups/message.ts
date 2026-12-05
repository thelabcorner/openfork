import { Session } from "@opencode-ai/schema/session"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { InvalidCursorError, SessionNotFoundError, UnknownError } from "../errors"

export const SessionMessagesQuery = Schema.Struct({
  limit: Schema.optional(
    Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(200)),
  ).annotate({
    description: "Maximum number of messages to return. When omitted, the endpoint returns its default page size.",
  }),
  order: Schema.optional(Schema.Union([Schema.Literal("asc"), Schema.Literal("desc")])).annotate({
    description: "Message order for the first page. Use desc for newest first or asc for oldest first.",
  }),
  cursor: Schema.optional(
    Schema.String.annotate({
      description:
        "Opaque pagination cursor returned as cursor.previous or cursor.next in the previous response. Do not combine with order.",
    }),
  ),
}).annotate({ identifier: "SessionMessagesQuery" })

/** The same schema is used by the HTTP boundary's single-pass serializer. */
export const SessionMessagesResponse = Schema.Struct({
  data: Schema.Array(SessionMessage.Message),
  windowed: Schema.Array(
    Schema.Struct({
      messageID: SessionMessage.ID,
      omittedContentItems: Schema.Number,
      truncatedStrings: Schema.Number,
    }),
  ),
  bytes: Schema.Number.annotate({ description: "UTF-8 byte length of the encoded JSON data array, excluding the response envelope." }),
  cursor: Schema.Struct({
    previous: Schema.String.pipe(Schema.optional),
    next: Schema.String.pipe(Schema.optional),
  }),
}).annotate({ identifier: "SessionMessagesResponse" })

export const MessageGroup = HttpApiGroup.make("server.message")
  .add(
    HttpApiEndpoint.get("session.messages", "/api/session/:sessionID/message", {
      params: { sessionID: Session.ID },
      query: SessionMessagesQuery,
      success: SessionMessagesResponse,
      error: [InvalidCursorError, SessionNotFoundError, UnknownError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.messages",
        summary: "Get session messages",
        description:
          "Retrieve lossless timeline message pages for a session. The limit counts messages, not bytes; bytes is the UTF-8 byte length of the encoded JSON data array (excluding the envelope), and windowed is retained for compatibility. Items keep the requested order across pages; use cursor.next or cursor.previous to move through the ordered timeline.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "messages",
      description: "Experimental message routes.",
    }),
  )
