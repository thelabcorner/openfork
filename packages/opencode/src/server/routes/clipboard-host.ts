// Raw route surface for the authenticated desktop clipboard host.
//
// This is a Tier 0 process-global registration surface: it must not cross
// InstanceStore/InstanceContextMiddleware. The desktop ClipboardHost POSTs its
// hello here with the sidecar's Basic auth; the route only records the
// memory-only loopback callback token in the process-global broker. Callers must
// provide the sidecar auth-only router middleware when mounting this layer.
//
// Request bodies are never logged. Nothing here reads the OS clipboard.

import { Effect } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { ClipboardHostBroker } from "@/clipboard/broker"

const readBody = (request: HttpServerRequest.HttpServerRequest) =>
  request.json.pipe(Effect.catch(() => Effect.succeed(null)))

export const clipboardHostRoute = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const broker = yield* ClipboardHostBroker.Service

    yield* router.add("POST", ClipboardHostBroker.CLIPBOARD_HELLO_PATH, (request) =>
      Effect.gen(function* () {
        const body = yield* readBody(request)
        const registration = ClipboardHostBroker.decodeRegistration(body)
        if (!registration) {
          return HttpServerResponse.jsonUnsafe(
            {
              data: {
                accepted: false,
                brokerProtocolVersion: ClipboardHostBroker.CLIPBOARD_PROTOCOL_VERSION,
                hostId: "",
              },
            },
            { status: 400 },
          )
        }
        return HttpServerResponse.jsonUnsafe(broker.register(registration))
      }),
    )

    yield* router.add("POST", ClipboardHostBroker.CLIPBOARD_EVENT_PATH, (request) =>
      Effect.gen(function* () {
        const body = yield* readBody(request)
        if (isRecord(body) && body["type"] === "host.stopping") {
          broker.clear({
            type: "host.stopping",
            ...(typeof body["hostId"] === "string" ? { hostId: body["hostId"] } : {}),
            ...(typeof body["generation"] === "string" ? { generation: body["generation"] } : {}),
          })
        }
        return HttpServerResponse.empty({ status: 204 })
      }),
    )
  }),
)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export * as ClipboardHostRoute from "./clipboard-host"
