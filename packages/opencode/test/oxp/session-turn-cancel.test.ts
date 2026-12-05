import { afterAll, describe, expect, test } from "bun:test"
import { Deferred, Effect, Fiber, ManagedRuntime } from "effect"
import { AppRuntime } from "@/effect/app-runtime"
import { InstanceStore } from "@/project/instance-store"
import { OxpSessionControl } from "@/oxp/session-control"
import { OxpSessionControlV1 } from "@/oxp/session-control-v1"
import { Session } from "@/session/session"
import { tmpdir } from "../fixture/fixture"
import { pollWithTimeout } from "../lib/effect"
import { reply, TestLLMServer } from "../lib/llm-server"
import { testProviderConfig } from "../lib/test-provider"

const llmRuntime = ManagedRuntime.make(TestLLMServer.layer)
const controlRuntime = ManagedRuntime.make(OxpSessionControlV1.layer)
afterAll(async () => {
  await controlRuntime.dispose()
  await llmRuntime.dispose()
})

const isTitleRequest = (hit: { body: Record<string, unknown> }) => {
  const tools = hit.body.tools
  return Array.isArray(tools) && JSON.stringify(tools).includes("generated_title")
}
const deferredAsPromise = <A>(deferred: Deferred.Deferred<A>) => Effect.runPromise(Deferred.await(deferred))
const inInstance = <A, E, R>(directory: string, effect: Effect.Effect<A, E, R>) =>
  InstanceStore.Service.use((instances) => instances.provide({ directory }, effect))

describe("OXP exact-turn waiter cancellation", () => {
  test(
    "abort releases the observer without cancelling the admitted turn",
    async () => {
      const llm = await llmRuntime.runPromise(TestLLMServer)
      const gate = Effect.runSync(Deferred.make<void>())
      const text = "cancel the observer, keep the execution"
      const resultText = "cancelled-observer execution completed"
      await llmRuntime.runPromise(
        llm.pushMatch(
          (hit) => !isTitleRequest(hit),
          reply().wait(deferredAsPromise(gate)).text(resultText).stop().item(),
        ),
      )
      const tmp = await tmpdir({ config: testProviderConfig(llm.url) })
      try {
        const session = await AppRuntime.runPromise(
          inInstance(
            tmp.path,
            Session.Service.use((sessions) =>
              sessions.create({ title: "OXP cancellation observer" }),
            ),
          ),
        )
        const target: OxpSessionControl.Target = { directory: tmp.path, sessionID: session.id }
        const controller = new AbortController()
        const pending = controlRuntime.runPromise(
          OxpSessionControl.Service.use((control) =>
            control.turn(target, { actorRef: "oxp:cancel-observer", text }, controller.signal),
          ),
        )
        await llmRuntime.runPromise(
          pollWithTimeout(
            llm.hits.pipe(
              Effect.map((hits) =>
                hits.some((hit) => !isTitleRequest(hit) && JSON.stringify(hit.body).includes(text))
                  ? true
                  : undefined,
              ),
            ),
            "cancelled turn never reached the provider",
            "20 seconds",
          ),
        )
        controller.abort()
        const error = await Promise.race([
          pending.then(
            () => undefined,
            (cause) => cause,
          ),
          Bun.sleep(10_000).then(() => new Error("abort did not settle the exact-turn waiter")),
        ])
        expect(error).toBeInstanceOf(OxpSessionControl.WaitCancelled)

        const readTranscript = () =>
          Effect.promise(() =>
            AppRuntime.runPromise(
              inInstance(
                tmp.path,
                Session.Service.use((sessions) => sessions.messages({ sessionID: session.id })),
              ),
            ),
          )
        const admitted = await Effect.runPromise(readTranscript())
        expect(
          admitted.some(
            (message) =>
              message.info.role === "user" &&
              message.parts.some((part) => part.type === "text" && part.text === text),
          ),
        ).toBe(true)

        await Effect.runPromise(Deferred.succeed(gate, undefined).pipe(Effect.asVoid))
        await Effect.runPromise(
          pollWithTimeout(
            readTranscript().pipe(
              Effect.map((messages) =>
                messages.some(
                  (message) =>
                    message.info.role === "assistant" &&
                    message.info.time.completed !== undefined &&
                    message.parts.some(
                      (part) => part.type === "text" && part.text.includes(resultText),
                    ),
                )
                  ? true
                  : undefined,
              ),
            ),
            "admitted execution stopped after observer cancellation",
            "20 seconds",
          ),
        )
      } finally {
        await Effect.runPromise(Deferred.succeed(gate, undefined).pipe(Effect.ignore))
        await tmp[Symbol.asyncDispose]()
      }
    },
    60_000,
  )

  test(
    "interrupting the caller Fiber without AbortSignal releases the observer but keeps execution",
    async () => {
      const llm = await llmRuntime.runPromise(TestLLMServer)
      const gate = Effect.runSync(Deferred.make<void>())
      const text = "interrupt the caller, keep the execution"
      const resultText = "interrupted-caller execution completed"
      await llmRuntime.runPromise(
        llm.pushMatch(
          (hit) => !isTitleRequest(hit),
          reply().wait(deferredAsPromise(gate)).text(resultText).stop().item(),
        ),
      )
      const tmp = await tmpdir({ config: testProviderConfig(llm.url) })
      try {
        const session = await AppRuntime.runPromise(
          inInstance(
            tmp.path,
            Session.Service.use((sessions) => sessions.create({ title: "OXP fiber interrupt" })),
          ),
        )
        const target: OxpSessionControl.Target = { directory: tmp.path, sessionID: session.id }
        const caller = Effect.runFork(
          Effect.promise(() =>
            controlRuntime.runPromise(
              OxpSessionControl.Service.use((control) =>
                control.turn(target, { actorRef: "oxp:fiber-interrupt", text }),
              ),
            ),
          ),
        )
        await llmRuntime.runPromise(
          pollWithTimeout(
            llm.hits.pipe(
              Effect.map((hits) =>
                hits.some((hit) => !isTitleRequest(hit) && JSON.stringify(hit.body).includes(text))
                  ? true
                  : undefined,
              ),
            ),
            "interrupted caller turn never reached the provider",
            "20 seconds",
          ),
        )
        await Effect.runPromise(Fiber.interrupt(caller))

        await Effect.runPromise(Deferred.succeed(gate, undefined).pipe(Effect.asVoid))
        const readTranscript = () =>
          Effect.promise(() =>
            AppRuntime.runPromise(
              inInstance(
                tmp.path,
                Session.Service.use((sessions) => sessions.messages({ sessionID: session.id })),
              ),
            ),
          )
        await Effect.runPromise(
          pollWithTimeout(
            readTranscript().pipe(
              Effect.map((messages) =>
                messages.some(
                  (message) =>
                    message.info.role === "user" &&
                    message.parts.some((part) => part.type === "text" && part.text === text),
                ) && messages.some(
                  (message) =>
                    message.info.role === "assistant" &&
                    message.info.time.completed !== undefined &&
                    message.parts.some((part) => part.type === "text" && part.text.includes(resultText)),
                )
                  ? true
                  : undefined,
              ),
            ),
            "admitted execution stopped after caller interruption",
            "20 seconds",
          ),
        )
      } finally {
        await Effect.runPromise(Deferred.succeed(gate, undefined).pipe(Effect.ignore))
        await tmp[Symbol.asyncDispose]()
      }
    },
    60_000,
  )
})
