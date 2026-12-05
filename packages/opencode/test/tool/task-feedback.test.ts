import { afterEach, describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Effect, Exit } from "effect"
import { eq } from "drizzle-orm"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionMetadataOwnership } from "@opencode-ai/core/session/metadata-ownership"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { TaskFeedback } from "@opencode-ai/core/session/task-feedback"
import { TaskFeedbackTable } from "@opencode-ai/core/session/task-feedback.sql"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { Agent } from "@/agent/agent"
import { BackgroundJob } from "@/background/job"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Project } from "@/project/project"
import { Question } from "@/question"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { SessionTelemetry } from "@opencode-ai/core/session/telemetry"
import { Usage } from "@/usage/usage"
import { Session } from "@/session/session"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionRunState } from "@/session/run-state"
import { SessionStatus } from "@/session/status"
import { MessageID, SessionID } from "@/session/schema"
import { Tool } from "@/tool/tool"
import { TaskFeedbackTool } from "@/tool/task-feedback"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { disposeAllInstances, provideInstance, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

afterEach(async () => {
  await disposeAllInstances()
})
const layer = LayerNode.compile(LayerNode.group([
  Agent.node, BackgroundJob.node, EventV2Bridge.node,
  CrossSpawnSpawner.node, Project.node, Question.node,
  Session.node, SessionProjector.node, SessionRunState.node,
  SessionStatus.node, Truncate.node, ToolRegistry.node,
  Database.node, TaskFeedback.node, RuntimeFlags.node, Ripgrep.node,
  Usage.node, SessionTelemetry.node,
]))
const it = testEffect(layer)
const ctx = (sessionID: SessionID, callID = "call_feedback") => ({
  sessionID, messageID: MessageID.ascending(), agent: "explore",
  callID, abort: new AbortController().signal,
  messages: [] as SessionV1.WithParts[],
  metadata: () => Effect.void, ask: () => Effect.void,
})
const setup = Effect.gen(function* () {
  const test = yield* TestInstance
  const sessions = yield* Session.Service
  const db = yield* Database.Service
  const parent = yield* provideInstance(test.directory)(sessions.create({ title: "Parent for feedback" }))
  const outsider = yield* provideInstance(test.directory)(sessions.create({ title: "Unrelated parent" }))
  const child = yield* provideInstance(test.directory)(sessions.create({
    parentID: parent.id,
    title: "Task child",
    agent: "explore",
    model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
  }))
  // Simulate the host-owned Task delegation capability. The core-domain tests
  // prove public/root metadata cannot impersonate this protected capability.
  yield* db.db.update(SessionTable).set({
    metadata: SessionMetadataOwnership.taskChild({
      parentSessionID: String(parent.id), agent: "explore",
      model: { providerID: "test", modelID: "test-model" },
      supervised: false,
    }),
  }).where(eq(SessionTable.id, child.id)).run().pipe(Effect.orDie)
  const tool = yield* provideInstance(test.directory)(Tool.init(yield* TaskFeedbackTool))
  return { parent, outsider, child, tool, db, test }
})
describe("Native Task feedback / no Swarm membership", () => {
  it.instance("provides a host-authenticated immutable finding revision and exact parent expansion", () =>
    Effect.gen(function* () {
      const { tool, child, parent, outsider, test } = yield* setup
      const first = yield* provideInstance(test.directory)(tool.execute({
        action: "send", kind: "progress", requestKey: "native-finding-root",
        body: "First finding from the child",
      }, ctx(child.id)))
      const originalID = (JSON.parse(first.output) as { receiptID: string }).receiptID
      const revised = yield* provideInstance(test.directory)(tool.execute({
        action: "revise", receiptId: originalID, body: "Corrected finding with precise provenance",
      } as any, ctx(child.id, "call_revision_one")))
      const revision = JSON.parse(revised.output) as {
        receiptID: string; revisionOfReceiptID: string; task_id: string; replayed: boolean; state: string
      }
      expect(revision.replayed).toBe(false)
      expect(revision.revisionOfReceiptID).toBe(originalID)
      expect(revision.task_id).toBe(String(child.id))
      expect(revision.state).toBe("recorded_unobserved")
      const exact = yield* provideInstance(test.directory)(tool.execute({
        action: "get", receiptId: originalID,
      }, ctx(parent.id)))
      expect(JSON.parse(exact.output).receipt.supersededByReceiptID).toBe(revision.receiptID)
      const listed = yield* provideInstance(test.directory)(tool.execute({ action: "list" }, ctx(parent.id)))
      expect(JSON.parse(listed.output).items.map((x: { id: string }) => x.id).sort()).toEqual([
        originalID, revision.receiptID,
      ].sort())
      const again = yield* provideInstance(test.directory)(tool.execute({
        action: "revise", receiptId: originalID, body: "Corrected finding with precise provenance",
      } as any, ctx(child.id, "call_revision_retry")))
      expect(JSON.parse(again.output).receiptID).toBe(revision.receiptID)
      expect(JSON.parse(again.output).replayed).toBe(true)
      const unauthorized = yield* provideInstance(test.directory)(tool.execute({
        action: "revise", receiptId: originalID, body: "Parent impersonates child",
      } as any, ctx(parent.id))).pipe(Effect.exit)
      expect(Exit.isFailure(unauthorized)).toBe(true)
      const foreign = yield* provideInstance(test.directory)(tool.execute({
        action: "get", receiptId: revision.receiptID,
      }, ctx(outsider.id))).pipe(Effect.exit)
      expect(Exit.isFailure(foreign)).toBe(true)
      const mixed = yield* provideInstance(test.directory)(tool.execute({
        action: "revise", receiptId: revision.receiptID, body: "Unauthorized action fields",
        yieldToParent: true,
      } as any, ctx(child.id))).pipe(Effect.exit)
      expect(Exit.isFailure(mixed)).toBe(true)
    }),
  )

  it.instance("registers the first-party tool without exposing parent/recipient inputs", () =>
    Effect.gen(function* () {
      const { tool } = yield* setup
      const registry = yield* ToolRegistry.Service
      expect(yield* registry.ids()).toContain("task_feedback")
      expect(tool.id).toBe("task_feedback")
      const agent = yield* (yield* Agent.Service).get("build")
      const visible = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test/model"),
        agent,
      })
      expect(visible.some((entry) => entry.id === "task_feedback")).toBe(true)
      const schema = tool.jsonSchema as { properties?: Record<string, unknown> }
      for (const forbidden of ["parentId", "parentSessionID", "to", "swarmId", "memberId"]) {
        expect(schema.properties?.[forbidden]).toBeUndefined()
      }
    }),
  )

  it.instance("executes child feedback through the actual provider registry policy, without Swarm membership", () =>
    Effect.gen(function* () {
      const { child, parent, db, test } = yield* setup
      const registry = yield* ToolRegistry.Service
      const agent = yield* (yield* Agent.Service).get("explore")
      const providerTools = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test/model"),
        agent,
      })
      const providerTool = providerTools.find((item) => item.id === "task_feedback")
      expect(providerTool).toBeDefined()
      const sent = yield* provideInstance(test.directory)(
        providerTool!.execute({
          action: "send", kind: "question",
          requestKey: "provider-path", body: "Did the real provider policy admit this child feedback?",
        } as any, ctx(child.id)),
      )
      expect(JSON.parse(sent.output).state).toBe("recorded_unobserved")
      const list = yield* provideInstance(test.directory)(
        providerTool!.execute({ action: "list" } as any, ctx(parent.id)),
      )
      expect(JSON.parse(list.output).items).toHaveLength(1)
      const originalReceipt = (JSON.parse(sent.output) as { receiptID: string }).receiptID
      const byID = yield* provideInstance(test.directory)(
        providerTool!.execute({ action: "get", receiptId: originalReceipt } as any, ctx(parent.id)),
      )
      expect(JSON.parse(byID.output).receipt.id).toBe(originalReceipt)
      // The new explore allowlist is not authorization to disregard a parent
      // or user-denied tool policy. Verify the actual provider closure refuses
      // this invocation before any Task-feedback database mutation.
      const deniedTools = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test/model"),
        agent,
        permission: [{ permission: "task_feedback", pattern: "*", action: "deny" }],
      })
      const deniedTool = deniedTools.find((item) => item.id === "task_feedback")
      expect(deniedTool).toBeDefined()
      const denied = yield* provideInstance(test.directory)(
        deniedTool!.execute({
          action: "send", kind: "progress",
          requestKey: "explicit-deny", body: "Should never be written",
        } as any, ctx(child.id)),
      ).pipe(Effect.exit)
      expect(Exit.isFailure(denied)).toBe(true)
      const deniedRead = yield* provideInstance(test.directory)(
        deniedTool!.execute({ action: "get", receiptId: originalReceipt } as any, ctx(parent.id)),
      ).pipe(Effect.exit)
      expect(Exit.isFailure(deniedRead)).toBe(true)
      const rows = yield* db.db.select().from(TaskFeedbackTable).all().pipe(Effect.orDie)
      expect(rows).toHaveLength(1)
      expect(rows[0]?.request_key).toBe("provider-path")
    }),
  )

  it.instance("publishes an actual Code-callable native capability with the same Task lineage and permission owner", () =>
    Effect.gen(function* () {
      const { child, parent, db, test } = yield* setup
      const registry = yield* ToolRegistry.Service
      const agent = yield* (yield* Agent.Service).get("explore")
      const inventory = yield* registry.capabilities({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test/model"),
        agent,
      })
      const native = inventory.byRef?.get("native:task_feedback")
      expect(native).toBeDefined()
      expect(native?.kind).toBe("native")
      expect(native?.codeCallable).toBe(true)
      expect(native?.authorityBinding).toBe("native:task_feedback")
      expect(native?.classifyWorkspaceMutation({ action: "send" })).toBe(false)
      expect(native?.inputSchema).toHaveProperty("properties")
      // This executes the exact semantic owner used by Code, without setting
      // up a fabricated caller, Web principal, or Swarm member.
      yield* native!.authorize({
        authority: { ruleset: agent.permission },
        args: { action: "send" },
      })
      const sent = yield* provideInstance(test.directory)(
        native!.invokeSemantic({
          action: "send", kind: "progress",
          requestKey: "code-semantic", body: "Semantic entry point is bound to the same child",
        }, ctx(child.id)),
      )
      expect(JSON.parse(sent.output).task_id).toBe(String(child.id))
      const parentView = yield* provideInstance(test.directory)(
        native!.invokeSemantic({ action: "list" }, ctx(parent.id)),
      )
      expect(JSON.parse(parentView.output).items).toHaveLength(1)
      yield* native!.authorize({ authority: { ruleset: agent.permission }, args: { action: "get" } })
      const codeReceipt = (JSON.parse(sent.output) as { receiptID: string }).receiptID
      const exact = yield* provideInstance(test.directory)(
        native!.invokeSemantic({ action: "get", receiptId: codeReceipt }, ctx(parent.id)),
      )
      expect(JSON.parse(exact.output).receipt.id).toBe(codeReceipt)
      // Code uses the SAME native authority and semantic execution owner for
      // explicit acknowledgment; it cannot synthesize a new parent principal.
      yield* native!.authorize({ authority: { ruleset: agent.permission }, args: { action: "acknowledge" } })
      const ack = yield* provideInstance(test.directory)(
        native!.invokeSemantic({ action: "acknowledge", receiptId: codeReceipt }, ctx(parent.id)),
      )
      expect(JSON.parse(ack.output).state).toBe("recipient_acknowledged")
      expect(JSON.parse(ack.output).observerSessionID).toBe(String(parent.id))
      const afterAck = yield* provideInstance(test.directory)(
        native!.invokeSemantic({ action: "get", receiptId: codeReceipt }, ctx(parent.id)),
      )
      expect(JSON.parse(afterAck.output).receipt.state).toBe("recipient_acknowledged")
      const deny = yield* native!.authorize({
        authority: {
          ruleset: [
            ...agent.permission,
            { permission: "task_feedback", pattern: "*", action: "deny" as const },
          ],
        },
        args: { action: "send" },
      }).pipe(Effect.exit)
      expect(Exit.isFailure(deny)).toBe(true)
      const denyAck = yield* native!.authorize({
        authority: {
          ruleset: [
            ...agent.permission,
            { permission: "task_feedback", pattern: "*", action: "deny" as const },
          ],
        },
        args: { action: "acknowledge" },
      }).pipe(Effect.exit)
      expect(Exit.isFailure(denyAck)).toBe(true)
      expect(yield* db.db.select().from(TaskFeedbackTable).all().pipe(Effect.orDie)).toHaveLength(1)
    }),
  )

  it.instance("opens a host-attention receipt directly, with exact parent-only authority and one-call answer status", () =>
    Effect.gen(function* () {
      const { parent, outsider, child, tool, db, test } = yield* setup
      const questionOutput = yield* provideInstance(test.directory)(tool.execute({
        action: "send", kind: "question", requestKey: "exact-lookup",
        body: "SENSITIVE_CHILD_DECISION: which media block survives the adapter?",
      }, ctx(child.id)))
      const question = JSON.parse(questionOutput.output) as { receiptID: string }
      const getExact = (receiptId: string, caller: SessionID) =>
        provideInstance(test.directory)(tool.execute({ action: "get", receiptId }, ctx(caller)))
      const initial = JSON.parse((yield* getExact(question.receiptID, parent.id)).output) as {
        relation: string; contentTrust: string
        receipt: { id: string; kind: string; body: string; answerReceiptID?: string }
      }
      expect(initial.relation).toBe("direct_task_children_only")
      expect(initial.contentTrust).toBe("untrusted-child-data")
      expect(initial.receipt.id).toBe(question.receiptID)
      expect(initial.receipt.kind).toBe("question")
      expect(initial.receipt.body).toContain("SENSITIVE_CHILD_DECISION")
      expect(initial.receipt.answerReceiptID).toBeUndefined()
      const answerOutput = yield* provideInstance(test.directory)(tool.execute({
        action: "answer", questionId: question.receiptID,
        body: "Keep native image blocks in the tool result; do not serialize as text.",
      }, ctx(parent.id)))
      const answer = JSON.parse(answerOutput.output) as { receiptID: string }
      const answered = JSON.parse((yield* getExact(question.receiptID, parent.id)).output) as {
        receipt: { id: string; answerReceiptID?: string; answerRecordedAt?: number }
      }
      expect(answered.receipt.answerReceiptID).toBe(answer.receiptID)
      expect(answered.receipt.answerRecordedAt).toBeNumber()
      for (const [receiptId, actor] of [
        [question.receiptID, outsider.id],
        [question.receiptID, child.id],
        [answer.receiptID, parent.id],
        ["tfs_00000000-0000-0000-0000-000000000000", parent.id],
      ] as const) {
        const denied = yield* getExact(receiptId, actor).pipe(Effect.exit)
        expect(Exit.isFailure(denied)).toBe(true)
      }
      for (const args of [
        { action: "get" },
        { action: "get", receiptId: question.receiptID, body: "inject" },
        { action: "get", receiptId: question.receiptID, limit: 30 },
        { action: "list", receiptId: question.receiptID },
        { action: "send", kind: "progress", requestKey: "misuse", body: "x", receiptId: question.receiptID },
        { action: "answer", questionId: question.receiptID, body: "x", receiptId: question.receiptID },
      ]) {
        const denied = yield* provideInstance(test.directory)(
          tool.execute(args as any, ctx(parent.id)),
        ).pipe(Effect.exit)
        expect(Exit.isFailure(denied)).toBe(true)
      }
      expect(yield* db.db.select().from(TaskFeedbackTable).all().pipe(Effect.orDie)).toHaveLength(2)
    }),
  )

  it.instance("denies native get/list after Task-child capability revocation", () =>
    Effect.gen(function* () {
      const { child, parent, tool, test, db } = yield* setup
      const send = yield* provideInstance(test.directory)(tool.execute({
        action: "send", kind: "question", requestKey: "revoked-native",
        body: "SECRET_REVOKED_NATIVE_REPORT",
      }, ctx(child.id)))
      const receiptId = JSON.parse(send.output).receiptID as string
      yield* db.db.update(SessionTable).set({ metadata: {} })
        .where(eq(SessionTable.id, child.id)).run().pipe(Effect.orDie)
      const get = yield* provideInstance(test.directory)(tool.execute({
        action: "get", receiptId,
      }, ctx(parent.id))).pipe(Effect.exit)
      expect(Exit.isFailure(get)).toBe(true)
      const list = yield* provideInstance(test.directory)(tool.execute({
        action: "list",
      }, ctx(parent.id)))
      expect(JSON.parse(list.output).items).toEqual([])
      expect(list.output).not.toContain("SECRET_REVOKED_NATIVE_REPORT")
    }),
  )

  it.instance("admits an explicit nonblocking question even when no foreground Task group exists, without pretending to yield", () =>
    Effect.gen(function* () {
      const { parent, child, tool, test } = yield* setup
      const send = () => provideInstance(test.directory)(tool.execute({
        action: "send", kind: "question", requestKey: "ask-with-no-parent-group",
        body: "QUESTION_WITH_NO_ACTIVE_PARENT_TOOL_GROUP",
        yieldToParent: true,
      }, ctx(child.id)))
      const first = yield* send()
      const output = JSON.parse(first.output)
      expect(output.state).toBe("recorded_unobserved")
      expect(output.foregroundYield).toBe("no_active_foreground_group")
      expect(output.replayed).toBe(false)
      const replay = JSON.parse((yield* send()).output)
      expect(replay.receiptID).toBe(output.receiptID)
      expect(replay.foregroundYield).toBe("already_recorded")
      expect(replay.replayed).toBe(true)

      for (const input of [
        { action: "send", kind: "progress", requestKey: "invalid-yield", body: "progress", yieldToParent: true },
        { action: "send", kind: "progress", requestKey: "invalid-false", body: "progress", yieldToParent: false },
        { action: "list", yieldToParent: true },
        { action: "get", receiptId: output.receiptID, yieldToParent: true },
        { action: "answer", questionId: output.receiptID, body: "answer", yieldToParent: true },
      ]) {
        const denied = yield* provideInstance(test.directory)(tool.execute(input as never, ctx(parent.id)))
          .pipe(Effect.exit)
        expect(Exit.isFailure(denied)).toBe(true)
      }
    }),
  )

  it.instance("records native parent/child acknowledgment only by explicit authenticated receipt action, never by reading", () =>
    Effect.gen(function* () {
      const { parent, outsider, child, tool, test } = yield* setup
      const invoke = (sessionID: SessionID, input: Record<string, unknown>) =>
        provideInstance(test.directory)(tool.execute(input as never, ctx(sessionID)))
      const question = JSON.parse((yield* invoke(child.id, {
        action: "send", kind: "question", requestKey: "native-ack-question",
        body: "PRIVATE_CHILD_FACT_FOR_ACK",
      })).output)
      const initial = JSON.parse((yield* invoke(parent.id, {
        action: "get", receiptId: question.receiptID,
      })).output)
      expect(initial.receipt.state).toBe("recorded_unobserved")
      expect(initial.receipt.acknowledgedAt).toBeUndefined()
      const parentAck = JSON.parse((yield* invoke(parent.id, {
        action: "acknowledge", receiptId: question.receiptID,
      })).output)
      expect(parentAck.replayed).toBe(false)
      expect(parentAck.state).toBe("recipient_acknowledged")
      expect(parentAck.basis).toBe("authenticated_explicit_tool_invocation")
      expect(parentAck.receiptID).toBe(question.receiptID)
      expect(parentAck.observerSessionID).toBe(String(parent.id))
      const replay = JSON.parse((yield* invoke(parent.id, {
        action: "acknowledge", receiptId: question.receiptID,
      })).output)
      expect(replay.replayed).toBe(true)
      expect(replay.acknowledgedAt).toBe(parentAck.acknowledgedAt)
      const updatedQuestion = JSON.parse((yield* invoke(parent.id, {
        action: "get", receiptId: question.receiptID,
      })).output)
      expect(updatedQuestion.receipt.state).toBe("recipient_acknowledged")
      expect(updatedQuestion.receipt.acknowledgedAt).toBe(parentAck.acknowledgedAt)
      const answer = JSON.parse((yield* invoke(parent.id, {
        action: "answer", questionId: question.receiptID,
        body: "PRIVATE_PARENT_ANSWER_FOR_ACK",
      })).output)
      const beforeReplies = JSON.parse((yield* invoke(child.id, {
        action: "replies",
      })).output)
      expect(beforeReplies.items[0].state).toBe("recorded_unobserved")
      const childAck = JSON.parse((yield* invoke(child.id, {
        action: "acknowledge", receiptId: answer.receiptID,
      })).output)
      expect(childAck.observerSessionID).toBe(String(child.id))
      expect(childAck.state).toBe("recipient_acknowledged")
      const afterQuestion = JSON.parse((yield* invoke(parent.id, {
        action: "get", receiptId: question.receiptID,
      })).output)
      expect(afterQuestion.receipt.answerAcknowledgedAt).toBe(childAck.acknowledgedAt)
      expect(JSON.stringify(afterQuestion)).not.toContain("PRIVATE_PARENT_ANSWER_FOR_ACK")
      for (const [sessionID, input] of [
        [outsider.id, { action: "acknowledge", receiptId: question.receiptID }],
        [child.id, { action: "acknowledge", receiptId: question.receiptID }],
        [parent.id, { action: "acknowledge", receiptId: answer.receiptID }],
        [parent.id, { action: "acknowledge" }],
        [parent.id, { action: "acknowledge", receiptId: question.receiptID, body: "forged" }],
        [child.id, { action: "acknowledge", receiptId: answer.receiptID, questionId: question.receiptID }],
        [child.id, { action: "replies", receiptId: answer.receiptID }],
      ] as Array<[SessionID, Record<string, unknown>]>) {
        const denied = yield* invoke(sessionID, input).pipe(Effect.exit)
        expect(Exit.isFailure(denied)).toBe(true)
      }
    }),
  )

  it.instance("sends from the actual child Tool.Context and lists on its parent", () =>
    Effect.gen(function* () {
      const { child, parent, outsider, tool, test } = yield* setup
      const first = yield* provideInstance(test.directory)(tool.execute({
        action: "send", kind: "question", requestKey: "rebase-decision",
        body: "Should I fix the failing adapter before the screenshot stack?",
      }, ctx(child.id)))
      const receipt = JSON.parse(first.output) as {
        state: string; task_id: string; parentSessionID: string; replayed: boolean
      }
      expect(receipt.state).toBe("recorded_unobserved")
      expect(receipt.task_id).toBe(String(child.id))
      expect(receipt.parentSessionID).toBe(String(parent.id))
      expect(receipt.replayed).toBe(false)
      const again = yield* provideInstance(test.directory)(tool.execute({
        action: "send", kind: "question", requestKey: "rebase-decision",
        body: "Should I fix the failing adapter before the screenshot stack?",
      }, ctx(child.id)))
      expect(JSON.parse(again.output).replayed).toBe(true)

      const parentView = yield* provideInstance(test.directory)(
        tool.execute({ action: "list", limit: 10 }, ctx(parent.id)),
      )
      const found = JSON.parse(parentView.output) as {
        items: Array<{ id: string; body: string; sourceCallID?: string; contentTrust: string }>; complete: boolean
      }
      expect(found.complete).toBe(true)
      expect(found.items).toHaveLength(1)
      expect(found.items[0]?.sourceCallID).toBe("call_feedback")
      expect(found.items[0]?.contentTrust).toBe("untrusted-child-data")
      expect(found.items[0]?.body).toContain("screenshot stack")

      const otherView = yield* provideInstance(test.directory)(
        tool.execute({ action: "list" }, ctx(outsider.id)),
      )
      expect(JSON.parse(otherView.output).items).toEqual([])
    }),
  )

  it.instance("records a correlated answer from the exact parent, then the original child retrieves it without an automatic new turn", () =>
    Effect.gen(function* () {
      const { parent, outsider, child, tool, test } = yield* setup
      const questionOutput = yield* provideInstance(test.directory)(
        tool.execute({
          action: "send", kind: "question", requestKey: "need-parent-choice",
          body: "Is the foreground question gate safe yet?",
        }, ctx(child.id)),
      )
      const question = JSON.parse(questionOutput.output) as { receiptID: string }
      const answerOutput = yield* provideInstance(test.directory)(
        tool.execute({
          action: "answer", questionId: question.receiptID,
          body: "Not until the parallel-foreground barrier is verified.",
        }, ctx(parent.id, "call_answer")),
      )
      const answer = JSON.parse(answerOutput.output) as {
        receiptID: string; questionID: string; task_id: string
        replayed: boolean; state: string
      }
      expect(answer.questionID).toBe(question.receiptID)
      expect(answer.task_id).toBe(String(child.id))
      expect(answer.replayed).toBe(false)
      expect(answer.state).toBe("recorded_unobserved")

      const repeated = yield* provideInstance(test.directory)(
        tool.execute({
          action: "answer", questionId: question.receiptID,
          body: "Not until the parallel-foreground barrier is verified.",
        }, ctx(parent.id)),
      )
      expect(JSON.parse(repeated.output).replayed).toBe(true)

      const childAnswers = yield* provideInstance(test.directory)(
        tool.execute({ action: "replies" }, ctx(child.id)),
      )
      const projected = JSON.parse(childAnswers.output) as {
        relation: string; items: Array<{ id: string; replyToID: string; body: string; contentTrust: string }>
        complete: boolean
      }
      expect(projected.relation).toBe("direct_task_parent_only")
      expect(projected.complete).toBe(true)
      expect(projected.items).toHaveLength(1)
      expect(projected.items[0]?.id).toBe(answer.receiptID)
      expect(projected.items[0]?.replyToID).toBe(question.receiptID)
      expect(projected.items[0]?.contentTrust).toBe("untrusted-parent-data")
      expect(projected.items[0]?.body).toContain("parallel-foreground barrier")

      const outsiderAnswer = yield* provideInstance(test.directory)(
        tool.execute({
          action: "answer", questionId: question.receiptID, body: "Spoofed",
        }, ctx(outsider.id)),
      ).pipe(Effect.exit)
      expect(Exit.isFailure(outsiderAnswer)).toBe(true)
      const parentAsChild = yield* provideInstance(test.directory)(
        tool.execute({ action: "replies" }, ctx(parent.id)),
      ).pipe(Effect.exit)
      expect(Exit.isFailure(parentAsChild)).toBe(true)
    }),
  )

  it.instance("rejects missing/wrong-action inputs and a root attempting a child send", () =>
    Effect.gen(function* () {
      const { parent, child, tool, test, db } = yield* setup
      const invalid = [
        { action: "send", body: "x", requestKey: "one" },
        { action: "send", kind: "question", body: "x" },
        { action: "send", kind: "progress", requestKey: "two", body: "x", cursor: "bad" },
        { action: "list", body: "injected" },
      ]
      for (const item of invalid) {
        const exit = yield* provideInstance(test.directory)(
          tool.execute(item as any, ctx(child.id)),
        ).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
      }
      const impersonation = yield* provideInstance(test.directory)(
        tool.execute({
          action: "send", kind: "progress", requestKey: "root-attempt", body: "spoofed",
        }, ctx(parent.id)),
      ).pipe(Effect.exit)
      expect(Exit.isFailure(impersonation)).toBe(true)
      const rows = yield* db.db.select().from(TaskFeedbackTable).all().pipe(Effect.orDie)
      expect(rows).toHaveLength(0)
    }),
  )
})
