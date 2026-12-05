import { afterAll, describe, expect, test } from "bun:test"
import { Deferred, Effect, ManagedRuntime, Option } from "effect"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionExecutionOwner } from "@opencode-ai/core/session/execution-owner"
import { SessionMetadataOwnership } from "@opencode-ai/core/session/metadata-ownership"
import { AppRuntime } from "@/effect/app-runtime"
import { InstanceStore } from "@/project/instance-store"
import { OxpSessionControl } from "@/oxp/session-control"
import { OxpSessionControlV1 } from "@/oxp/session-control-v1"
import { Session } from "@/session/session"
import { Goal } from "@opencode-ai/core/goal"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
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

const response = (text: string) => reply().text(text).stop().item()
const deferredAsPromise = <A>(deferred: Deferred.Deferred<A>) => Effect.runPromise(Deferred.await(deferred))

const isGoalAuditorRequest = (hit: { body: Record<string, unknown> }) => {
  const tools = hit.body.tools
  return Array.isArray(tools) && JSON.stringify(tools).includes("audit_verdict")
}

const inInstance = <A, E, R>(directory: string, effect: Effect.Effect<A, E, R>) =>
  InstanceStore.Service.use((instances) => instances.provide({ directory }, effect))

const assistantText = (messages: readonly SessionV1.WithParts[]) => {
  const assistant = [...messages].reverse().find((message) => message.info.role === "assistant")
  if (!assistant) return undefined
  return assistant.parts
    .filter((part): part is Extract<(typeof assistant.parts)[number], { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("")
}

describe("OxpSessionControlV1 supervised turn lifetime", () => {
  test("translates native host-owned delegated-worker rejection into the portable control error", async () => {
    const llm = await llmRuntime.runPromise(TestLLMServer)
    const tmp = await tmpdir({ config: testProviderConfig(llm.url) })
    try {
      const origin = {
        producer: "oxp",
        principalRef: "oxp:session-control-host-owned",
        invocationRef: "oxp-inv:session-control-host-owned",
        rootRef: "root-session-control-host-owned",
        agent: "build",
        model: {
          providerID: "test",
          modelID: "test-model",
        },
        nestedDelegation: false,
      } as const
      const session = await AppRuntime.runPromise(
        inInstance(
          tmp.path,
          Session.Service.use((sessions) =>
            sessions.create({
              title: "OXP host-owned adapter projection",
              metadata: SessionMetadataOwnership.delegatedWorker(origin),
            }),
          ),
        ),
      )
      const target: OxpSessionControl.Target = {
        directory: tmp.path,
        sessionID: session.id,
      }

      const error = await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) =>
          control.send(target, {
            actorRef: "oxp:test-session-control",
            text: "must remain producer-owned",
          }),
        ).pipe(Effect.flip),
      )

      expect(error).toBeInstanceOf(OxpSessionControl.HostOwned)
      expect(error).toMatchObject({
        sessionID: session.id,
        kind: "delegated_worker",
      })
    } finally {
      await tmp[Symbol.asyncDispose]()
    }
  })

  test("archive and delete reuse the native Session lifecycle", async () => {
    const tmp = await tmpdir()
    try {
      const seeded = await AppRuntime.runPromise(
        inInstance(
          tmp.path,
          Session.Service.use((sessions) =>
            Effect.gen(function* () {
              const archived = yield* sessions.create({ title: "OXP lifecycle archive" })
              const parent = yield* sessions.create({ title: "OXP lifecycle delete" })
              const child = yield* sessions.create({ title: "OXP lifecycle child", parentID: parent.id })
              return { archived, parent, child }
            }),
          ),
        ),
      )

      await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) =>
          control.archive({ directory: tmp.path, sessionID: seeded.archived.id }),
        ),
      )

      const archived = await AppRuntime.runPromise(
        inInstance(
          tmp.path,
          Session.Service.use((sessions) => sessions.get(seeded.archived.id)),
        ),
      )
      expect(archived.time.archived).toBeNumber()

      await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) =>
          control.unarchive({ directory: tmp.path, sessionID: seeded.archived.id }),
        ),
      )
      const unarchived = await AppRuntime.runPromise(
        inInstance(
          tmp.path,
          Session.Service.use((sessions) => sessions.get(seeded.archived.id)),
        ),
      )
      expect(unarchived.time.archived).toBeUndefined()

      await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) =>
          control.delete({ directory: tmp.path, sessionID: seeded.parent.id }),
        ),
      )

      const deleted = await AppRuntime.runPromise(
        inInstance(
          tmp.path,
          Session.Service.use((sessions) =>
            Effect.all(
              [
                sessions.get(seeded.parent.id).pipe(Effect.option),
                sessions.get(seeded.child.id).pipe(Effect.option),
              ],
              { concurrency: "unbounded" },
            ),
          ),
        ),
      )
      expect(Option.isNone(deleted[0])).toBe(true)
      expect(Option.isNone(deleted[1])).toBe(true)
    } finally {
      await tmp[Symbol.asyncDispose]()
    }
  })

  test("send returns while its supervised turn survives the control request", async () => {
    const llm = await llmRuntime.runPromise(TestLLMServer)
    await llmRuntime.runPromise(
      llm.pushMatch((hit) => !isTitleRequest(hit), response("session control send result")),
    )

    const tmp = await tmpdir({ config: testProviderConfig(llm.url) })
    try {
      const session = await AppRuntime.runPromise(
        inInstance(
          tmp.path,
          Session.Service.use((sessions) => sessions.create({ title: "OXP Session send scope" })),
        ),
      )
      const target: OxpSessionControl.Target = {
        directory: tmp.path,
        sessionID: session.id,
      }

      const admitted = await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) =>
          control.send(target, {
            actorRef: "oxp:test-session-control",
            text: "produce the send result",
          }),
        ),
      )

      expect(admitted.paused).toBe(false)
      expect(admitted.admittedMessageID.length).toBeGreaterThan(0)

      const text = await AppRuntime.runPromise(
        inInstance(
          tmp.path,
          Session.Service.use((sessions) =>
            pollWithTimeout(
              Effect.gen(function* () {
                const messages = yield* sessions.messages({ sessionID: session.id })
                const text = assistantText(messages)
                return text?.includes("session control send result") ? text : undefined
              }),
              "OXP Session send fiber did not outlive the control request",
              "20 seconds",
            ),
          ),
        ),
      )

      expect(text).toContain("session control send result")
    } finally {
      await tmp[Symbol.asyncDispose]()
    }
  }, 60_000)

  test("send admitted while a discovery turn is busy is durably drained instead of sitting inert", async () => {
    const llm = await llmRuntime.runPromise(TestLLMServer)
    const gate = Effect.runSync(Deferred.make<void>())
    await llmRuntime.runPromise(
      llm.pushMatch(
        (hit) => !isTitleRequest(hit),
        reply().wait(deferredAsPromise(gate)).text("initial discovery result").stop().item(),
      ),
    )
    await llmRuntime.runPromise(
      llm.pushMatch((hit) => !isTitleRequest(hit), response("canonical handoff executed")),
    )

    const tmp = await tmpdir({ config: testProviderConfig(llm.url) })
    try {
      const session = await AppRuntime.runPromise(
        inInstance(
          tmp.path,
          Session.Service.use((sessions) => sessions.create({ title: "OXP busy send drain" })),
        ),
      )
      const target: OxpSessionControl.Target = {
        directory: tmp.path,
        sessionID: session.id,
      }
      const discoveryText = "perform initial discovery only"
      const handoffText = "execute the latest canonical implementation handoff"

      await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) =>
          control.send(target, {
            actorRef: "oxp:test-busy-send-discovery",
            text: discoveryText,
          }),
        ),
      )

      await llmRuntime.runPromise(
        pollWithTimeout(
          llm.hits.pipe(
            Effect.map((hits) =>
              hits.some(
                (hit) =>
                  !isTitleRequest(hit) &&
                  JSON.stringify(hit.body).includes(discoveryText),
              )
                ? true
                : undefined,
            ),
          ),
          "initial OXP discovery turn never entered the provider",
          "20 seconds",
        ),
      )

      const handoff = await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) =>
          control.send(target, {
            actorRef: "oxp:test-busy-send-handoff",
            text: handoffText,
          }),
        ),
      )
      expect(handoff.paused).toBe(false)

      await Effect.runPromise(Deferred.succeed(gate, undefined).pipe(Effect.asVoid))

      const executed = await AppRuntime.runPromise(
        inInstance(
          tmp.path,
          Session.Service.use((sessions) =>
            pollWithTimeout(
              Effect.gen(function* () {
                const messages = yield* sessions.messages({ sessionID: session.id })
                const assistant = messages.find(
                  (message) =>
                    message.info.role === "assistant" &&
                    String(message.info.parentID) === handoff.admittedMessageID &&
                    message.info.time.completed !== undefined,
                )
                if (!assistant) return undefined
                const text = assistant.parts
                  .filter(
                    (part): part is Extract<(typeof assistant.parts)[number], { type: "text" }> =>
                      part.type === "text",
                  )
                  .map((part) => part.text)
                  .join("")
                return text.includes("canonical handoff executed") ? assistant : undefined
              }),
              "queued OXP handoff remained inert after the discovery turn settled",
              "20 seconds",
            ),
          ),
        ),
      )

      if (executed.info.role !== "assistant") throw new Error("expected the queued OXP handoff to complete as an assistant turn")
      expect(String(executed.info.parentID)).toBe(handoff.admittedMessageID)
      const providerHits = await llmRuntime.runPromise(llm.hits)
      expect(
        providerHits.some(
          (hit) => !isTitleRequest(hit) && JSON.stringify(hit.body).includes(handoffText),
        ),
      ).toBe(true)
    } finally {
      await Effect.runPromise(Deferred.succeed(gate, undefined).pipe(Effect.ignore))
      await tmp[Symbol.asyncDispose]()
    }
  }, 60_000)

  test("turn waits for its exact busy-session handoff rather than the older discovery turn", async () => {
    const llm = await llmRuntime.runPromise(TestLLMServer)
    const discoveryGate = Effect.runSync(Deferred.make<void>())
    const handoffGate = Effect.runSync(Deferred.make<void>())
    await llmRuntime.runPromise(
      llm.pushMatch(
        (hit) => !isTitleRequest(hit),
        reply().wait(deferredAsPromise(discoveryGate)).text("discovery completed").stop().item(),
      ),
    )
    await llmRuntime.runPromise(
      llm.pushMatch(
        (hit) => !isTitleRequest(hit),
        reply().wait(deferredAsPromise(handoffGate)).text("exact handoff completed").stop().item(),
      ),
    )

    const tmp = await tmpdir({ config: testProviderConfig(llm.url) })
    try {
      const session = await AppRuntime.runPromise(
        inInstance(
          tmp.path,
          Session.Service.use((sessions) => sessions.create({ title: "OXP exact busy turn fence" })),
        ),
      )
      const target: OxpSessionControl.Target = {
        directory: tmp.path,
        sessionID: session.id,
      }
      const discoveryText = "inspect the codebase before implementation"
      const handoffText = "now execute the canonical implementation"

      await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) =>
          control.send(target, {
            actorRef: "oxp:test-exact-turn-discovery",
            text: discoveryText,
          }),
        ),
      )
      await llmRuntime.runPromise(
        pollWithTimeout(
          llm.hits.pipe(
            Effect.map((hits) =>
              hits.some(
                (hit) =>
                  !isTitleRequest(hit) &&
                  JSON.stringify(hit.body).includes(discoveryText),
              )
                ? true
                : undefined,
            ),
          ),
          "initial OXP discovery turn never entered the provider",
          "20 seconds",
        ),
      )

      let turnSettled = false
      const turn = controlRuntime
        .runPromise(
          OxpSessionControl.Service.use((control) =>
            control.turn(target, {
              actorRef: "oxp:test-exact-turn-handoff",
              text: handoffText,
            }),
          ),
        )
        .then((result) => {
          turnSettled = true
          return result
        })

      await Effect.runPromise(Deferred.succeed(discoveryGate, undefined).pipe(Effect.asVoid))
      await llmRuntime.runPromise(
        pollWithTimeout(
          llm.hits.pipe(
            Effect.map((hits) =>
              hits.some(
                (hit) =>
                  !isTitleRequest(hit) &&
                  JSON.stringify(hit.body).includes(handoffText),
              )
                ? true
                : undefined,
            ),
          ),
          "queued OXP exact handoff never entered the provider after discovery settled",
          "20 seconds",
        ),
      )

      // The old discovery run has already completed. The exact-turn fence must
      // remain pending while the handoff's own provider cycle is still held.
      expect(turnSettled).toBe(false)

      await Effect.runPromise(Deferred.succeed(handoffGate, undefined).pipe(Effect.asVoid))
      const result = await turn
      expect(result.paused).toBe(false)
      expect(result.resultMessageID).toBeDefined()

      const exact = await AppRuntime.runPromise(
        inInstance(
          tmp.path,
          Session.Service.use((sessions) =>
            sessions.findMessage(
              session.id,
              (message) =>
                message.info.role === "assistant" &&
                String(message.info.id) === result.resultMessageID,
            ),
          ),
        ),
      )
      expect(Option.isSome(exact)).toBe(true)
      if (Option.isSome(exact)) {
        if (exact.value.info.role !== "assistant") throw new Error("expected the exact OXP turn result to be an assistant")
        expect(String(exact.value.info.parentID)).toBe(result.admittedMessageID)
      }
    } finally {
      await Effect.runPromise(Deferred.succeed(discoveryGate, undefined).pipe(Effect.ignore))
      await Effect.runPromise(Deferred.succeed(handoffGate, undefined).pipe(Effect.ignore))
      await tmp[Symbol.asyncDispose]()
    }
  }, 60_000)

  test("resume of an empty paused OXP session does not fabricate a provider turn", async () => {
    const llm = await llmRuntime.runPromise(TestLLMServer)
    const tmp = await tmpdir({ config: testProviderConfig(llm.url) })
    try {
      const session = await AppRuntime.runPromise(
        inInstance(
          tmp.path,
          Session.Service.use((sessions) => sessions.create({ title: "OXP empty resume" })),
        ),
      )
      const target: OxpSessionControl.Target = { directory: tmp.path, sessionID: session.id }
      const callsBefore = await llmRuntime.runPromise(llm.calls)
      await controlRuntime.runPromise(OxpSessionControl.Service.use((control) => control.pause(target)))
      await controlRuntime.runPromise(OxpSessionControl.Service.use((control) => control.resume(target)))
      await Bun.sleep(100)
      const snapshot = await AppRuntime.runPromise(
        inInstance(
          tmp.path,
          Effect.gen(function* () {
            const sessionService = yield* Session.Service
            const execution = yield* SessionExecutionOwner.Service
            return {
              info: yield* sessionService.get(session.id),
              history: yield* sessionService.messages({ sessionID: session.id }),
              owner: yield* execution.snapshot(session.id),
            }
          }),
        ),
      )
      expect(snapshot.info.pausedAt).toBeUndefined()
      expect(snapshot.owner.generation).toBe(0)
      expect(snapshot.history).toHaveLength(0)
      expect(await llmRuntime.runPromise(llm.calls)).toBe(callsBefore)
    } finally {
      await tmp[Symbol.asyncDispose]()
    }
  }, 60_000)

  test("resume drains a paused admitted turn on the layer-owned scope", async () => {
    const llm = await llmRuntime.runPromise(TestLLMServer)
    await llmRuntime.runPromise(
      llm.pushMatch((hit) => !isTitleRequest(hit), response("session control resume result")),
    )

    const tmp = await tmpdir({ config: testProviderConfig(llm.url) })
    try {
      const session = await AppRuntime.runPromise(
        inInstance(
          tmp.path,
          Session.Service.use((sessions) => sessions.create({ title: "OXP Session resume scope" })),
        ),
      )
      const target: OxpSessionControl.Target = {
        directory: tmp.path,
        sessionID: session.id,
      }

      await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) => control.pause(target)),
      )

      const admitted = await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) =>
          control.send(target, {
            actorRef: "oxp:test-session-control",
            text: "produce the resume result",
          }),
        ),
      )
      expect(admitted.paused).toBe(true)

      await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) => control.resume(target)),
      )

      const text = await AppRuntime.runPromise(
        inInstance(
          tmp.path,
          Session.Service.use((sessions) =>
            pollWithTimeout(
              Effect.gen(function* () {
                const messages = yield* sessions.messages({ sessionID: session.id })
                const text = assistantText(messages)
                return text?.includes("session control resume result") ? text : undefined
              }),
              "OXP Session resume fiber did not survive the control request",
              "20 seconds",
            ),
          ),
        ),
      )

      expect(text).toContain("session control resume result")
    } finally {
      await tmp[Symbol.asyncDispose]()
    }
  }, 60_000)

  test("goal create via OXP control focuses a real Goal for the target session", async () => {
    const tmp = await tmpdir()
    try {
      const session = await AppRuntime.runPromise(
        inInstance(tmp.path, Session.Service.use((sessions) => sessions.create({ title: "OXP goal create" }))),
      )
      const target: OxpSessionControl.Target = { directory: tmp.path, sessionID: session.id }
      const created = await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) =>
          control.goal(target, { action: "create", objective: "Ship the OXP-created release", criteria: ["Release ships"] }),
        ),
      )
      expect(created.action).toBe("create")
      expect(created.goal.goal.id.startsWith("gol_")).toBe(true)
      expect(created.goal.goal.objective).toBe("Ship the OXP-created release")

      const status = await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) => control.goal(target, { action: "status" })),
      )
      expect(status.goal.goal.id).toBe(created.goal.goal.id)

      // Child-session goal creation is refused by GoalAgent directly:
      const child = await AppRuntime.runPromise(
        inInstance(tmp.path, Session.Service.use((sessions) => sessions.create({ title: "OXP goal child", parentID: session.id }))),
      )
      const childDenied = await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) =>
          control.goal({ directory: tmp.path, sessionID: child.id }, { action: "create", objective: "Must fail for child" }),
        ).pipe(Effect.exit),
      )
      expect(childDenied._tag).toBe("Failure")

      // Cross-session authorization failure: a goal action targeting a session
      // that does not exist fails closed, never creates a Goal.
      const missing = await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) =>
          control.goal({ directory: tmp.path, sessionID: "ses_missing_goal_target" }, { action: "create", objective: "Must fail" }),
        ).pipe(Effect.exit),
      )
      expect(missing._tag).toBe("Failure")
    } finally {
      await tmp[Symbol.asyncDispose]()
    }
  })

  test("authenticated OXP supervisor explicitly resumes a blocked Goal without creating a duplicate", async () => {
    const tmp = await tmpdir()
    try {
      const session = await AppRuntime.runPromise(
        inInstance(tmp.path, Session.Service.use((sessions) => sessions.create({ title: "OXP Goal resume" }))),
      )
      const target: OxpSessionControl.Target = { directory: tmp.path, sessionID: session.id }
      const created = await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) =>
          control.goal(target, { action: "create", objective: "Complete existing Goal", criteria: ["Finish safely"] }),
        ),
      )
      const blocked = await AppRuntime.runPromise(
        inInstance(tmp.path, Goal.Service.use((goals) =>
          goals.transition({
            id: created.goal.goal.id,
            expectedRevision: created.goal.goal.revision,
            action: "block",
            blocker: "An outdated approval gate",
          }),
        )),
      )
      expect(blocked.goal.status).toBe("blocked")
      const resumed = await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) =>
          control.goal(target, { action: "resume", expectedRevision: blocked.goal.revision }),
        ),
      )
      expect(resumed.action).toBe("resume")
      expect(resumed.goal.goal.status).toBe("active")
      expect(resumed.goal.goal.blocker).toBeUndefined()
      expect(resumed.goal.goal.id).toBe(created.goal.goal.id)
      expect(resumed.goal.goal.objective).toBe("Complete existing Goal")
      const stale = await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) =>
          control.goal(target, { action: "resume", expectedRevision: blocked.goal.revision }),
        ).pipe(Effect.exit),
      )
      expect(stale._tag).toBe("Failure")
    } finally {
      await tmp[Symbol.asyncDispose]()
    }
  })

  test("authorized Goal resume is revision-fenced, audited, and wakes as an OXP synthetic turn", async () => {
    const llm = await llmRuntime.runPromise(TestLLMServer)
    await llmRuntime.runPromise(llm.pushMatch((hit) => !isTitleRequest(hit), response("resumed Goal work")))
    const tmp = await tmpdir({ config: testProviderConfig(llm.url) })
    try {
      const session = await AppRuntime.runPromise(
        inInstance(tmp.path, Session.Service.use((sessions) => sessions.create({ title: "OXP Goal resume" }))),
      )
      const target: OxpSessionControl.Target = {
        directory: tmp.path,
        sessionID: session.id,
        actorRef: "oxp:fixture-connector",
      }
      const blocked = await AppRuntime.runPromise(
        inInstance(
          tmp.path,
          Goal.Service.use((goals) =>
            Effect.gen(function* () {
              const created = yield* goals.create({
                projectID: session.projectID,
                title: "Resume authorized diagnostic",
                objective: "Run the already-authorized isolated diagnostic within its existing scope.",
                criteria: ["Complete the diagnostic"],
              })
              const active = yield* goals.transition({
                id: created.goal.id,
                expectedRevision: created.goal.revision,
                action: "start",
              })
              yield* goals.focus({ goalID: active.goal.id, sessionID: session.id })
              return yield* goals.transition({
                id: active.goal.id,
                expectedRevision: active.goal.revision,
                action: "block",
                blocker: "Recovered authorization is documented; resume explicitly.",
              })
            }),
          ),
        ),
      )

      const stale = await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) =>
          control.goal(target, { action: "resume", expectedRevision: blocked.goal.revision - 1 }).pipe(Effect.exit),
        ),
      )
      expect(stale._tag).toBe("Failure")
      const unfenced = await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) =>
          control.goal(target, { action: "resume" }).pipe(Effect.exit),
        ),
      )
      expect(unfenced._tag).toBe("Failure")
      const stillBlocked = await AppRuntime.runPromise(
        inInstance(tmp.path, Goal.Service.use((goals) => goals.get(blocked.goal.id))),
      )
      expect(stillBlocked.goal.status).toBe("blocked")

      const resumed = await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) =>
          control.goal(target, { action: "resume", expectedRevision: blocked.goal.revision }),
        ),
      )
      expect(resumed.goal.goal.status).toBe("active")
      const audit = await AppRuntime.runPromise(
        inInstance(tmp.path, Goal.Service.use((goals) => goals.audit(blocked.goal.id))),
      )
      const resumedEvent = [...audit].reverse().find((event) =>
        event.type === "transitioned" && event.payload.action === "resume",
      )
      expect(resumedEvent).toMatchObject({
        actor: "agent",
        type: "transitioned",
        payload: {
          action: "resume",
          source: "oxp.supervisor",
          actorRef: "oxp:fixture-connector",
        },
      })
      const transcript = await AppRuntime.runPromise(
        inInstance(tmp.path, Session.Service.use((sessions) => sessions.messages({ sessionID: session.id }))),
      )
      expect(transcript.some((message) =>
        message.info.role === "user" &&
        message.info.provenance?.owner === "host" &&
        message.info.provenance.source === "oxp.supervisor",
      )).toBe(true)
      expect(assistantText(transcript)).toContain("resumed Goal work")
    } finally {
      await tmp[Symbol.asyncDispose]()
    }
  }, 60_000)

  test("request_verification dispatches the native independent auditor instead of stranding verifying state", async () => {
    const llm = await llmRuntime.runPromise(TestLLMServer)
    const tmp = await tmpdir({ config: testProviderConfig(llm.url) })
    try {
      const session = await AppRuntime.runPromise(
        inInstance(
          tmp.path,
          Session.Service.use((sessions) => sessions.create({ title: "OXP Goal verification dispatch" })),
        ),
      )
      const target: OxpSessionControl.Target = {
        directory: tmp.path,
        sessionID: session.id,
      }

      // auditGoal requires a durable worker prompt so it can recover worker
      // model/source provenance independently of the OXP caller. Seed one
      // ordinary worker turn before creating/focusing the Goal.
      await llmRuntime.runPromise(
        llm.pushMatch((hit) => !isTitleRequest(hit) && !isGoalAuditorRequest(hit), response("seed worker turn")),
      )
      const worker = await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) =>
          control.turn(target, {
            actorRef: "oxp:test-goal-verification",
            text: "seed a worker prompt before verification",
          }),
        ),
      )
      expect(worker.resultMessageID).toBeDefined()

      const seeded = await AppRuntime.runPromise(
        inInstance(
          tmp.path,
          Goal.Service.use((goals) =>
            Effect.gen(function* () {
              const created = yield* goals.create({
                projectID: session.projectID,
                title: "Verify through OXP",
                objective: "Prove OXP request_verification launches the native auditor.",
                criteria: ["The independent auditor runs"],
                auditorPolicy: {
                  model: {
                    providerID: ProviderV2.ID.make("test"),
                    id: ModelV2.ID.make("test-model"),
                  },
                },
              })
              const active = yield* goals.transition({
                id: created.goal.id,
                expectedRevision: created.goal.revision,
                action: "start",
              })
              yield* goals.focus({ goalID: active.goal.id, sessionID: session.id })
              return {
                revision: active.goal.revision,
                criterionID: active.criteria[0]!.id,
              }
            }),
          ),
        ),
      )

      await llmRuntime.runPromise(
        llm.pushMatch(
          isGoalAuditorRequest,
          reply()
            .tool("audit_verdict", {
              decision: "complete",
              rationale: "The OXP verification request reached the independent auditor.",
              progressMade: true,
              criteria: [
                {
                  criterionID: seeded.criterionID,
                  status: "passed",
                  evidence: "independent auditor executed",
                },
              ],
            })
            .item(),
        ),
      )

      const dispatched = await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) =>
          control.goal(target, {
            action: "request_verification",
            expectedRevision: seeded.revision,
          }),
        ),
      )

      // Dispatch is asynchronous and must not synthesize the legacy
      // active -> verifying transition itself.
      expect(dispatched.goal.goal.status).toBe("active")

      const settled = await AppRuntime.runPromise(
        inInstance(
          tmp.path,
          Goal.Service.use((goals) =>
            pollWithTimeout(
              Effect.gen(function* () {
                const focused = yield* goals.focused(session.id)
                return focused?.detail.goal.status === "completed" ? focused.detail : undefined
              }),
              "OXP request_verification did not dispatch the independent auditor",
              // This is an eventual-dispatch correctness assertion, not a
              // latency SLO. Full-suite AppRuntime/filesystem contention can
              // exceed 20s while the same local auditor path remains healthy.
              "40 seconds",
            ),
          ),
        ),
      )

      expect(settled.goal.status).toBe("completed")
      expect(settled.goal.auditorRuns).toBe(1)
      expect(settled.criteria[0]?.status).toBe("passed")

      // Recovery compatibility: older OXP builds could strand a Goal by applying
      // the lifecycle transition without dispatching the auditor. The fixed
      // adapter must accept that already-verifying state and route it through the
      // same native requestGoalAudit owner.
      const strandedSession = await AppRuntime.runPromise(
        inInstance(
          tmp.path,
          Session.Service.use((sessions) => sessions.create({ title: "OXP stranded verifying recovery" })),
        ),
      )
      const strandedTarget: OxpSessionControl.Target = {
        directory: tmp.path,
        sessionID: strandedSession.id,
      }
      await llmRuntime.runPromise(
        llm.pushMatch((hit) => !isTitleRequest(hit) && !isGoalAuditorRequest(hit), response("seed stranded worker turn")),
      )
      await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) =>
          control.turn(strandedTarget, {
            actorRef: "oxp:test-goal-verification-recovery",
            text: "seed worker prompt for stranded verification recovery",
          }),
        ),
      )

      const stranded = await AppRuntime.runPromise(
        inInstance(
          tmp.path,
          Goal.Service.use((goals) =>
            Effect.gen(function* () {
              const created = yield* goals.create({
                projectID: strandedSession.projectID,
                title: "Recover stranded verification",
                objective: "Dispatch an auditor for an already-verifying Goal.",
                criteria: ["The orphaned verifying Goal is audited"],
                auditorPolicy: {
                  model: {
                    providerID: ProviderV2.ID.make("test"),
                    id: ModelV2.ID.make("test-model"),
                  },
                },
              })
              const active = yield* goals.transition({
                id: created.goal.id,
                expectedRevision: created.goal.revision,
                action: "start",
              })
              yield* goals.focus({ goalID: active.goal.id, sessionID: strandedSession.id })
              const verifying = yield* goals.transition({
                id: active.goal.id,
                expectedRevision: active.goal.revision,
                action: "request_verification",
              })
              return {
                revision: verifying.goal.revision,
                criterionID: verifying.criteria[0]!.id,
              }
            }),
          ),
        ),
      )
      await llmRuntime.runPromise(
        llm.pushMatch(
          isGoalAuditorRequest,
          reply()
            .tool("audit_verdict", {
              decision: "complete",
              rationale: "The previously stranded verifying Goal reached the independent auditor.",
              progressMade: true,
              criteria: [
                {
                  criterionID: stranded.criterionID,
                  status: "passed",
                  evidence: "orphaned verifying state recovered",
                },
              ],
            })
            .item(),
        ),
      )
      const recoveredDispatch = await controlRuntime.runPromise(
        OxpSessionControl.Service.use((control) =>
          control.goal(strandedTarget, {
            action: "request_verification",
            expectedRevision: stranded.revision,
          }),
        ),
      )
      expect(recoveredDispatch.goal.goal.status).toBe("verifying")
      const recovered = await AppRuntime.runPromise(
        inInstance(
          tmp.path,
          Goal.Service.use((goals) =>
            pollWithTimeout(
              Effect.gen(function* () {
                const focused = yield* goals.focused(strandedSession.id)
                return focused?.detail.goal.status === "completed" ? focused.detail : undefined
              }),
              "OXP request_verification did not recover the already-verifying Goal",
              "40 seconds",
            ),
          ),
        ),
      )
      expect(recovered.goal.auditorRuns).toBe(1)
      expect(recovered.criteria[0]?.status).toBe("passed")
    } finally {
      await tmp[Symbol.asyncDispose]()
    }
  }, 120_000)
})
