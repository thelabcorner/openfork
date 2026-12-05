import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import os from "node:os"
import path from "node:path"
import { eq } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionMetadataOwnership } from "@opencode-ai/core/session/metadata-ownership"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { TaskFeedback } from "@opencode-ai/core/session/task-feedback"
import { TaskFeedbackTable } from "@opencode-ai/core/session/task-feedback.sql"
import { TaskFeedbackAcknowledgmentTable } from "@opencode-ai/core/session/task-feedback-acknowledgment.sql"
import { SwarmMessageTable, SwarmMessageDeliveryTable, SwarmTable } from "@opencode-ai/core/swarm/sql"
import { testEffect } from "./lib/effect"

const isolatedDb = () =>
  Layer.suspend(() => Database.layerFromPath(path.join(os.tmpdir(), "openfork-task-feedback-" + randomUUID() + ".db")))
const restartLayer = (file: string) => AppNodeBuilder.build(
  LayerNode.group([Database.node, TaskFeedback.node]),
  [[Database.node, Database.layerFromPath(file)]],
)
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, TaskFeedback.node]),
    [[Database.node, isolatedDb()]],
  ),
)
const dir = "/task-feedback-root"
const project = ProjectV2.ID.make("prj_task_feedback")
const agent = "explore"
const model = { providerID: "test", modelID: "test-model" }
const row = (id: SessionSchema.ID) => ({
  id, project_id: project, slug: String(id), directory: dir,
  title: String(id), version: "test", agent,
  model: { providerID: model.providerID, id: model.modelID },
})
const meta = (parentID: SessionSchema.ID) =>
  SessionMetadataOwnership.taskChild({
    parentSessionID: String(parentID),
    agent, model, supervised: false,
  })

const seed = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db.insert(ProjectTable).values({
    id: project, worktree: AbsolutePath.make(dir), sandboxes: [],
  }).run().pipe(Effect.orDie)
  const parentA = SessionSchema.ID.make("ses_task_feedback_parent_a")
  const parentB = SessionSchema.ID.make("ses_task_feedback_parent_b")
  const childA = SessionSchema.ID.make("ses_task_feedback_child_a")
  const childB = SessionSchema.ID.make("ses_task_feedback_child_b")
  const bare = SessionSchema.ID.make("ses_task_feedback_bare")
  const forged = SessionSchema.ID.make("ses_task_feedback_forged")
  yield* db.insert(SessionTable).values([
    row(parentA),
    row(parentB),
    { ...row(childA), parent_id: parentA, metadata: meta(parentA) },
    { ...row(childB), parent_id: parentB, metadata: meta(parentB) },
    { ...row(bare), parent_id: parentA },
    { ...row(forged), parent_id: parentA, metadata: meta(parentB) },
  ]).run().pipe(Effect.orDie)
  return { parentA, parentB, childA, childB, bare, forged }
})

const append = (childID: SessionSchema.ID, key: string, body = "What should I prioritize?") =>
  TaskFeedback.Service.use((service) => service.append({
    callerSessionID: childID,
    kind: "question",
    requestKey: key,
    body,
    sourceMessageID: "msg_parent_finding",
    sourceCallID: "call_parent_finding",
  }))

describe("Task-lineage feedback (not Swarm)", () => {
  it.effect("preserves a linear immutable finding revision chain with explicit source receipts", () =>
    Effect.gen(function* () {
      const { parentA, parentB, childA, childB, bare } = yield* seed
      const service = yield* TaskFeedback.Service
      const original = yield* service.append({
        callerSessionID: childA, kind: "progress", requestKey: "finding-root",
        body: "Initial observation: endpoint seems healthy", sourceMessageID: "msg_finding_v1",
      })
      const revised = yield* service.revise({
        callerSessionID: childA, priorReceiptID: original.signal.id,
        body: "Corrected observation: endpoint intermittently fails",
        sourceMessageID: "msg_finding_v2", sourceCallID: "call_finding_v2",
      })
      expect(revised.replayed).toBe(false)
      expect(revised.signal.kind).toBe("finding_revision")
      expect(revised.signal.replyToID).toBe(original.signal.id)
      expect(revised.signal.sourceMessageID).toBe("msg_finding_v2")
      const latest = yield* service.revise({
        callerSessionID: childA, priorReceiptID: revised.signal.id,
        body: "Confirmed: endpoint fails only when authorization expires",
        sourceMessageID: "msg_finding_v3",
      })
      expect(latest.signal.replyToID).toBe(revised.signal.id)
      // Protect the host-owned revision namespace before any successor exists.
      const reserved = yield* service.append({
        callerSessionID: childA, kind: "progress", requestKey: "revision:" + latest.signal.id,
        body: "Attempted fake revision collision",
      }).pipe(Effect.flip)
      expect(reserved._tag).toBe("TaskFeedback.Rejected")
      const replayed = yield* service.revise({
        callerSessionID: childA, priorReceiptID: original.signal.id,
        body: "Corrected observation: endpoint intermittently fails",
        sourceMessageID: "msg_retry_must_not_rewrite",
      })
      expect(replayed.replayed).toBe(true)
      expect(replayed.signal.id).toBe(revised.signal.id)
      expect(replayed.signal.sourceMessageID).toBe("msg_finding_v2")
      const originalView = yield* service.get({ callerSessionID: parentA, receiptID: original.signal.id })
      const middleView = yield* service.get({ callerSessionID: parentA, receiptID: revised.signal.id })
      const newestView = yield* service.get({ callerSessionID: parentA, receiptID: latest.signal.id })
      expect(originalView.body).toBe("Initial observation: endpoint seems healthy")
      expect(originalView.supersededByReceiptID).toBe(revised.signal.id)
      expect(middleView.supersededByReceiptID).toBe(latest.signal.id)
      expect(newestView.supersededByReceiptID).toBeUndefined()
      expect(newestView.replyToID).toBe(revised.signal.id)
      const page = yield* service.list({ callerSessionID: parentA })
      expect(page.items.map((item) => item.id).sort()).toEqual([
        original.signal.id, revised.signal.id, latest.signal.id,
      ].sort())
      expect(page.items.find((item) => item.id === original.signal.id)?.supersededByReceiptID).toBe(revised.signal.id)
      const conflict = yield* service.revise({
        callerSessionID: childA, priorReceiptID: original.signal.id,
        body: "A competing rewrite of v1",
      }).pipe(Effect.flip)
      expect(conflict._tag).toBe("TaskFeedback.Conflict")
      const foreign = yield* service.revise({
        callerSessionID: childB, priorReceiptID: revised.signal.id, body: "Foreign rewrite",
      }).pipe(Effect.flip)
      expect(foreign._tag).toBe("TaskFeedback.Rejected")
      const bareAttempt = yield* service.revise({
        callerSessionID: bare, priorReceiptID: original.signal.id, body: "Unbound rewrite",
      }).pipe(Effect.flip)
      expect(bareAttempt._tag).toBe("TaskFeedback.Rejected")
      const unrelated = yield* service.get({ callerSessionID: parentB, receiptID: latest.signal.id }).pipe(Effect.flip)
      expect(unrelated._tag).toBe("TaskFeedback.Rejected")
      const acknowledged = yield* service.acknowledge({
        callerSessionID: parentA, receiptID: latest.signal.id, sourceMessageID: "msg_reviewed_v3",
      })
      expect(acknowledged.replayed).toBe(false)
      expect((yield* service.get({ callerSessionID: parentA, receiptID: latest.signal.id })).state).toBe("recipient_acknowledged")
      const question = yield* append(childA, "question-is-not-a-finding")
      const answer = yield* service.reply({
        callerSessionID: parentA, questionID: question.signal.id,
        body: "The question is answered, not revisable as a child finding.",
      })
      for (const priorReceiptID of [question.signal.id, answer.signal.id]) {
        const nonFinding = yield* service.revise({
          callerSessionID: childA, priorReceiptID,
          body: "An illicit replacement of question/answer history",
        }).pipe(Effect.flip)
        expect(nonFinding._tag).toBe("TaskFeedback.Rejected")
      }
      const { db } = yield* Database.Service
      yield* db.update(SessionTable).set({ time_archived: Date.now() })
        .where(eq(SessionTable.id, childA)).run().pipe(Effect.orDie)
      const revokedWrite = yield* service.revise({
        callerSessionID: childA, priorReceiptID: latest.signal.id,
        body: "A correction after Task capability revocation",
      }).pipe(Effect.flip)
      expect(revokedWrite._tag).toBe("TaskFeedback.Rejected")
      const revokedRead = yield* service.get({
        callerSessionID: parentA, receiptID: revised.signal.id,
      }).pipe(Effect.flip)
      expect(revokedRead._tag).toBe("TaskFeedback.Rejected")
      const filtered = yield* service.list({ callerSessionID: parentA })
      expect(JSON.stringify(filtered)).not.toContain("Corrected observation")
    }),
  )

  it.effect("records a nonblocking question, projects source identity and never creates Swarm state", () =>
    Effect.gen(function* () {
      const { parentA, childA } = yield* seed
      const { db } = yield* Database.Service
      const service = yield* TaskFeedback.Service
      const added = yield* append(childA, "ask-priority", "Which issue is the release blocker?")
      expect(added.replayed).toBe(false)
      expect(added.signal.parentSessionID).toBe(String(parentA))
      expect(added.signal.childSessionID).toBe(String(childA))
      expect(added.signal.kind).toBe("question")
      expect(added.signal.state).toBe("recorded_unobserved")
      expect(added.signal.contentTrust).toBe("untrusted-child-data")
      expect(added.signal.sourceMessageID).toBe("msg_parent_finding")
      expect(added.signal.sourceCallID).toBe("call_parent_finding")
      const found = yield* service.list({ callerSessionID: parentA })
      expect(found.complete).toBe(true)
      expect(found.items).toHaveLength(1)
      expect(found.items[0]?.id).toBe(added.signal.id)
      expect(yield* db.select().from(SwarmTable).all().pipe(Effect.orDie)).toEqual([])
      expect(yield* db.select().from(SwarmMessageTable).all().pipe(Effect.orDie)).toEqual([])
      expect(yield* db.select().from(SwarmMessageDeliveryTable).all().pipe(Effect.orDie)).toEqual([])
    }),
  )

  it.effect("does not fabricate receipt acknowledgment from get/list; authentic parent can explicitly acknowledge once", () =>
    Effect.gen(function* () {
      const { parentA, parentB, childA, childB, bare, forged } = yield* seed
      const service = yield* TaskFeedback.Service
      const first = yield* append(childA, "observe-question", "PRIVATE_CHILD_RECEIPT_FOR_PARENT")
      const foreign = yield* append(childB, "observe-foreign", "PRIVATE_OTHER_PARENT")
      const read = yield* service.get({ callerSessionID: parentA, receiptID: first.signal.id })
      const listed = yield* service.list({ callerSessionID: parentA })
      expect(read.state).toBe("recorded_unobserved")
      expect(read.acknowledgedAt).toBeUndefined()
      expect(listed.items[0]?.acknowledgedAt).toBeUndefined()
      const receipt = yield* service.acknowledge({
        callerSessionID: parentA, receiptID: first.signal.id,
        sourceMessageID: "msg_parent_observer_a", sourceCallID: "call_explicit_ack_a",
      })
      expect(receipt.replayed).toBe(false)
      expect(receipt.acknowledgment.receiptID).toBe(first.signal.id)
      expect(receipt.acknowledgment.observerSessionID).toBe(String(parentA))
      expect(receipt.acknowledgment.sourceCallID).toBe("call_explicit_ack_a")
      expect(receipt.acknowledgment.state).toBe("recipient_acknowledged")
      expect(receipt.acknowledgment.acknowledgedAt).toBeGreaterThan(0)
      const again = yield* service.acknowledge({
        callerSessionID: parentA, receiptID: first.signal.id,
        sourceMessageID: "msg_retry_must_not_overwrite", sourceCallID: "call_retry",
      })
      expect(again.replayed).toBe(true)
      expect(again.acknowledgment).toEqual(receipt.acknowledgment)
      const replayedQuestion = yield* append(childA, "observe-question", "PRIVATE_CHILD_RECEIPT_FOR_PARENT")
      expect(replayedQuestion.replayed).toBe(true)
      expect(replayedQuestion.signal.state).toBe("recipient_acknowledged")
      expect(replayedQuestion.signal.acknowledgedAt).toBe(receipt.acknowledgment.acknowledgedAt)
      const after = yield* service.get({ callerSessionID: parentA, receiptID: first.signal.id })
      expect(after.state).toBe("recipient_acknowledged")
      expect(after.acknowledgedAt).toBe(receipt.acknowledgment.acknowledgedAt)
      const projected = yield* service.list({ callerSessionID: parentA })
      expect(projected.items[0]?.acknowledgedAt).toBe(receipt.acknowledgment.acknowledgedAt)
      expect(projected.items[0]?.body).toContain("PRIVATE_CHILD_RECEIPT")
      expect(JSON.stringify(projected)).not.toContain("PRIVATE_OTHER_PARENT")
      for (const [callerSessionID, receiptID] of [
        [parentB, first.signal.id], [childA, first.signal.id],
        [childB, first.signal.id], [bare, first.signal.id],
        [forged, first.signal.id], [parentA, foreign.signal.id],
        [parentA, "tfs_00000000-0000-4000-8000-000000000000"],
      ] as const) {
        const rejected = yield* service.acknowledge({ callerSessionID, receiptID, sourceMessageID: "msg_unauthorized_ack" }).pipe(Effect.flip)
        expect(rejected._tag).toBe("TaskFeedback.Rejected")
      }
      expect((yield* service.get({ callerSessionID: parentA, receiptID: first.signal.id })).id)
        .toBe(first.signal.id)
      // Acknowledging a question is NOT answering/closing the decision. Its
      // unresolved receipt must still appear in bounded attention snapshots.
      const attention = yield* service.attention({ callerSessionID: parentA, childSessionID: childA })
      expect(attention.questionIDs).toEqual([first.signal.id])
      const progress = yield* service.append({
        callerSessionID: childA, kind: "progress", requestKey: "ack-progress",
        body: "New independent progress without a decision request",
      })
      const progressAck = yield* service.acknowledge({
        callerSessionID: parentA, receiptID: progress.signal.id,
        sourceMessageID: "msg_parent_progress_read",
      })
      expect(progressAck.replayed).toBe(false)
      const progressView = yield* service.get({ callerSessionID: parentA, receiptID: progress.signal.id })
      expect(progressView.state).toBe("recipient_acknowledged")
      expect(progressView.acknowledgedAt).toBe(progressAck.acknowledgment.acknowledgedAt)
      expect((yield* service.attention({ callerSessionID: parentA, childSessionID: childA })).questionIDs)
        .toEqual([first.signal.id])
    }),
  )

  it.effect("child can acknowledge ONLY its original parent's answer; parent sees status without answer-body access", () =>
    Effect.gen(function* () {
      const { parentA, parentB, childA, childB } = yield* seed
      const { db } = yield* Database.Service
      const service = yield* TaskFeedback.Service
      const question = yield* append(childA, "reply-observed", "Can I ship the fix?")
      const answer = yield* service.reply({
        callerSessionID: parentA, questionID: question.signal.id,
        body: "SECRET_PARENT_ANSWER_FOR_CHILD",
      })
      const before = yield* service.replies({ callerSessionID: childA })
      expect(before.items[0]?.state).toBe("recorded_unobserved")
      expect(before.items[0]?.acknowledgedAt).toBeUndefined()
      expect((yield* service.get({ callerSessionID: parentA, receiptID: question.signal.id }))
        .answerAcknowledgedAt).toBeUndefined()
      const ack = yield* service.acknowledge({
        callerSessionID: childA, receiptID: answer.signal.id,
        sourceMessageID: "msg_child_replies_call", sourceCallID: "call_ack_answer",
      })
      expect(ack.replayed).toBe(false)
      expect(ack.acknowledgment.observerSessionID).toBe(String(childA))
      const seen = yield* service.replies({ callerSessionID: childA })
      expect(seen.items[0]?.state).toBe("recipient_acknowledged")
      expect(seen.items[0]?.acknowledgedAt).toBe(ack.acknowledgment.acknowledgedAt)
      const replayedAnswer = yield* service.reply({
        callerSessionID: parentA, questionID: question.signal.id,
        body: "SECRET_PARENT_ANSWER_FOR_CHILD",
      })
      expect(replayedAnswer.replayed).toBe(true)
      expect(replayedAnswer.signal.state).toBe("recipient_acknowledged")
      expect(replayedAnswer.signal.acknowledgedAt).toBe(ack.acknowledgment.acknowledgedAt)
      const parentQuestion = yield* service.get({ callerSessionID: parentA, receiptID: question.signal.id })
      expect(parentQuestion.answerReceiptID).toBe(answer.signal.id)
      expect(parentQuestion.answerAcknowledgedAt).toBe(ack.acknowledgment.acknowledgedAt)
      const parentList = yield* service.list({ callerSessionID: parentA })
      expect(parentList.items[0]?.answerAcknowledgedAt).toBe(ack.acknowledgment.acknowledgedAt)
      expect(JSON.stringify(parentQuestion)).not.toContain("SECRET_PARENT_ANSWER")
      expect(JSON.stringify(parentList)).not.toContain("SECRET_PARENT_ANSWER")
      for (const callerSessionID of [parentA, parentB, childB]) {
        const denied = yield* service.acknowledge({
          callerSessionID, receiptID: answer.signal.id,
          sourceMessageID: "msg_wrong_recipient",
        }).pipe(Effect.flip)
        expect(denied._tag).toBe("TaskFeedback.Rejected")
      }
      // A formerly authorized recipient cannot acknowledge after revocation;
      // neither a saved ID nor a previously read answer is a lasting grant.
      yield* db.update(SessionTable).set({ time_archived: Date.now() })
        .where(eq(SessionTable.id, childA)).run().pipe(Effect.orDie)
      const rejected = yield* service.acknowledge({
        callerSessionID: childA, receiptID: answer.signal.id,
        sourceMessageID: "msg_revoked_recipient",
      }).pipe(Effect.flip)
      expect(rejected._tag).toBe("TaskFeedback.Rejected")
    }),
  )

  it.effect("opens one exact parent-owned feedback receipt without paging or leaking foreign/answer rows", () =>
    Effect.gen(function* () {
      const { parentA, parentB, childA, childB } = yield* seed
      const { db } = yield* Database.Service
      const service = yield* TaskFeedback.Service
      const question = yield* append(childA, "exact-get", "SENSITIVE_CHILD_QUESTION: inspect structured media")
      // Large unrelated evidence backlogs cannot hide an exact receipt.
      for (let i = 0; i < 63; i++) {
        yield* service.append({
          callerSessionID: childA, requestKey: "progress-" + i,
          kind: "progress", body: "Irrelevant progress " + i,
        })
      }
      const foreignQuestion = yield* append(childB, "foreign-receipt", "FOREIGN_SECRET")
      const exact = yield* service.get({ callerSessionID: parentA, receiptID: question.signal.id })
      expect(exact.id).toBe(question.signal.id)
      expect(exact.kind).toBe("question")
      expect(exact.body).toContain("SENSITIVE_CHILD_QUESTION")
      expect(exact.sourceCallID).toBe("call_parent_finding")
      expect(exact.state).toBe("recorded_unobserved")
      expect(exact.answerReceiptID).toBeUndefined()
      const answer = yield* service.reply({
        callerSessionID: parentA, questionID: question.signal.id,
        body: "Preserve the native image block and avoid text flattening",
      })
      const after = yield* service.get({ callerSessionID: parentA, receiptID: question.signal.id })
      expect(after.answerReceiptID).toBe(answer.signal.id)
      expect(after.answerRecordedAt).toBeNumber()
      // Only the original child can see a parent's answer through replies.
      const directAnswer = yield* service.get({
        callerSessionID: parentA, receiptID: answer.signal.id,
      }).pipe(Effect.flip)
      expect(directAnswer._tag).toBe("TaskFeedback.Rejected")
      const others = [
        { callerSessionID: parentB, receiptID: question.signal.id },
        { callerSessionID: childA, receiptID: question.signal.id },
        { callerSessionID: parentA, receiptID: foreignQuestion.signal.id },
        { callerSessionID: parentA, receiptID: "tfs_00000000-0000-0000-0000-000000000000" },
        { callerSessionID: parentA, receiptID: "not-an-id" },
      ]
      for (const probe of others) {
        const denied = yield* service.get(probe).pipe(Effect.flip)
        expect(denied._tag).toBe("TaskFeedback.Rejected")
      }
      expect(yield* db.select().from(SwarmTable).all().pipe(Effect.orDie)).toEqual([])
      expect(yield* db.select().from(SwarmMessageTable).all().pipe(Effect.orDie)).toEqual([])
    }),
  )

  it.effect("revokes exact Task feedback and parent list after archival or child model drift", () =>
    Effect.gen(function* () {
      const { parentA, childA } = yield* seed
      const { db } = yield* Database.Service
      const feedback = yield* TaskFeedback.Service
      const written = yield* append(childA, "revocation", "SECRET_REVOKED_TASK_QUESTION")
      const exact = () => feedback.get({ callerSessionID: parentA, receiptID: written.signal.id })
      expect((yield* exact()).id).toBe(written.signal.id)
      yield* db.update(SessionTable).set({ time_archived: 777 })
        .where(eq(SessionTable.id, parentA)).run().pipe(Effect.orDie)
      expect((yield* exact().pipe(Effect.flip))._tag).toBe("TaskFeedback.Rejected")
      expect((yield* feedback.list({ callerSessionID: parentA }).pipe(Effect.flip))._tag).toBe("TaskFeedback.Rejected")
      yield* db.update(SessionTable).set({ time_archived: null })
        .where(eq(SessionTable.id, parentA)).run().pipe(Effect.orDie)
      yield* db.update(SessionTable).set({ model: { providerID: "test", id: "changed-model" } })
        .where(eq(SessionTable.id, childA)).run().pipe(Effect.orDie)
      expect((yield* exact().pipe(Effect.flip))._tag).toBe("TaskFeedback.Rejected")
      const page = yield* feedback.list({ callerSessionID: parentA })
      expect(page.items).toEqual([])
      expect(JSON.stringify(page)).not.toContain("SECRET_REVOKED_TASK_QUESTION")
    }),
  )

  it.effect("revokes exact and paginated Task content for archived, forged, special and rerouted child lineage", () =>
    Effect.gen(function* () {
      const { parentA, parentB, childA } = yield* seed
      const { db } = yield* Database.Service
      const service = yield* TaskFeedback.Service
      const item = yield* append(childA, "content-lineage-revocation", "SECRET_OLD_TASK_PAYLOAD")
      for (const changed of [
        { time_archived: 25 },
        { metadata: {} },
        { metadata: meta(parentB) },
        { metadata: { ...meta(parentA), specialAgent: "goal-auditor" } },
        { parent_id: parentB },
        { directory: "/moved-outside-project" },
      ]) {
        yield* db.update(SessionTable).set(changed)
          .where(eq(SessionTable.id, childA)).run().pipe(Effect.orDie)
        expect((yield* service.get({
          callerSessionID: parentA, receiptID: item.signal.id,
        }).pipe(Effect.flip))._tag).toBe("TaskFeedback.Rejected")
        const listed = yield* service.list({ callerSessionID: parentA })
        expect(listed.items).toEqual([])
        expect(JSON.stringify(listed)).not.toContain("SECRET_OLD_TASK_PAYLOAD")
        yield* db.update(SessionTable).set({
          time_archived: null, metadata: meta(parentA), parent_id: parentA,
          directory: dir, model: { providerID: "test", id: "test-model" },
        }).where(eq(SessionTable.id, childA)).run().pipe(Effect.orDie)
        expect((yield* service.get({ callerSessionID: parentA, receiptID: item.signal.id })).id)
          .toBe(item.signal.id)
      }
    }),
  )

  it.effect("retrieves valid older Task feedback despite many newer revoked sibling messages", () =>
    Effect.gen(function* () {
      const { parentA, childA } = yield* seed
      const { db } = yield* Database.Service
      const feedback = yield* TaskFeedback.Service
      const sibling = SessionSchema.ID.make("ses_task_feedback_valid_older")
      yield* db.insert(SessionTable).values({
        ...row(sibling), parent_id: parentA, metadata: meta(parentA),
      }).run().pipe(Effect.orDie)
      const surviving = yield* append(sibling, "older-valid", "VALID_TASK_EVIDENCE")
      for (let i = 0; i < 67; i++) {
        yield* append(childA, "revoked-history-" + i, "SECRET_REVOKED_SIBLING_" + i)
      }
      yield* db.update(SessionTable).set({ metadata: {} })
        .where(eq(SessionTable.id, childA)).run().pipe(Effect.orDie)
      const seen: string[] = []
      let cursor: string | undefined
      let sawEmptyPending = false
      let pages = 0
      for (; pages < 20; pages++) {
        const page = yield* feedback.list({
          callerSessionID: parentA, limit: 4, ...(cursor ? { cursor } : {}),
        })
        expect(page.items.length).toBeLessThanOrEqual(4)
        if (page.items.length === 0 && !page.complete) sawEmptyPending = true
        expect(JSON.stringify(page)).not.toContain("SECRET_REVOKED_SIBLING_")
        seen.push(...page.items.map((value) => value.id))
        if (page.complete) {
          expect(page.nextCursor).toBeUndefined()
          break
        }
        expect(page.nextCursor).toBeString()
        cursor = page.nextCursor
      }
      expect(pages).toBeGreaterThan(0)
      expect(sawEmptyPending).toBe(true)
      expect(pages).toBeLessThan(20)
      expect(seen).toEqual([surviving.signal.id])
    }),
  )

  it.effect("replays the same intent exactly once and refuses conflicting reuse", () =>
    Effect.gen(function* () {
      const { childA } = yield* seed
      const first = yield* append(childA, "ask-1", "Which task first?")
      const second = yield* append(childA, "ask-1", "Which task first?")
      expect(second.replayed).toBe(true)
      expect(second.signal.id).toBe(first.signal.id)
      const conflict = yield* append(childA, "ask-1", "Changed question").pipe(Effect.flip)
      expect(conflict._tag).toBe("TaskFeedback.Conflict")
      const { db } = yield* Database.Service
      const rows = yield* db.select().from(TaskFeedbackTable).all().pipe(Effect.orDie)
      expect(rows).toHaveLength(1)
    }),
  )

  it.effect("rejects bare children, forged parent lineage, roots and special agents", () =>
    Effect.gen(function* () {
      const { parentA, bare, forged, childA } = yield* seed
      const { db } = yield* Database.Service
      for (const actor of [parentA, bare, forged]) {
        const denied = yield* append(actor, "ask-forged").pipe(Effect.flip)
        expect(denied._tag).toBe("TaskFeedback.Rejected")
      }
      yield* db.update(SessionTable)
        .set({ metadata: { ...meta(parentA), specialAgent: "goal-auditor" } })
        .where(eq(SessionTable.id, childA)).run().pipe(Effect.orDie)
      const specialDenied = yield* append(childA, "ask-special").pipe(Effect.flip)
      expect(specialDenied._tag).toBe("TaskFeedback.Rejected")
      expect(yield* db.select().from(TaskFeedbackTable).all().pipe(Effect.orDie)).toHaveLength(0)
    }),
  )

  it.effect("refuses archived lineage, changed routing and invalid byte/intent bounds", () =>
    Effect.gen(function* () {
      const { parentA, childA } = yield* seed
      const { db } = yield* Database.Service
      const invalid = [
        { requestKey: "spaces in key", body: "hi" },
        { requestKey: "key-valid", body: " " },
        { requestKey: "key-valid", body: "💿".repeat(1200) },
      ]
      const service = yield* TaskFeedback.Service
      for (const row of invalid) {
        const rejected = yield* service.append({ ...row, callerSessionID: childA, kind: "progress" }).pipe(Effect.flip)
        expect(rejected._tag).toBe("TaskFeedback.Rejected")
      }
      yield* db.update(SessionTable).set({ time_archived: 1 })
        .where(eq(SessionTable.id, parentA)).run().pipe(Effect.orDie)
      expect((yield* append(childA, "archived-parent").pipe(Effect.flip))._tag).toBe("TaskFeedback.Rejected")
      yield* db.update(SessionTable).set({ time_archived: null })
        .where(eq(SessionTable.id, parentA)).run().pipe(Effect.orDie)
      yield* db.update(SessionTable).set({ model: { providerID: "test", id: "another-model" } })
        .where(eq(SessionTable.id, childA)).run().pipe(Effect.orDie)
      expect((yield* append(childA, "route-changed").pipe(Effect.flip))._tag).toBe("TaskFeedback.Rejected")
    }),
  )

  it.effect("correlates a durable parent answer with a question and exposes it only to the original child", () =>
    Effect.gen(function* () {
      const { parentA, parentB, childA, childB } = yield* seed
      const { db } = yield* Database.Service
      const service = yield* TaskFeedback.Service
      const question = yield* append(childA, "decision", "Should I prioritize pagination?")
      const first = yield* service.reply({
        callerSessionID: parentA,
        questionID: question.signal.id,
        body: "Yes; prioritize the stable cursor and preserve evidence.",
        sourceMessageID: "msg_parent_response",
        sourceCallID: "call_parent_response",
      })
      expect(first.replayed).toBe(false)
      expect(first.signal.kind).toBe("answer")
      expect(first.signal.replyToID).toBe(question.signal.id)
      expect(first.signal.contentTrust).toBe("untrusted-parent-data")
      expect(first.signal.state).toBe("recorded_unobserved")
      const replay = yield* service.reply({
        callerSessionID: parentA,
        questionID: question.signal.id,
        body: "Yes; prioritize the stable cursor and preserve evidence.",
      })
      expect(replay.replayed).toBe(true)
      expect(replay.signal.id).toBe(first.signal.id)
      const differing = yield* service.reply({
        callerSessionID: parentA, questionID: question.signal.id, body: "Actually, do something else.",
      }).pipe(Effect.flip)
      expect(differing._tag).toBe("TaskFeedback.Conflict")

      const parentView = yield* service.list({ callerSessionID: parentA })
      expect(parentView.items).toHaveLength(1)
      expect(parentView.items[0]?.kind).toBe("question")
      expect(parentView.items[0]?.answerReceiptID).toBe(first.signal.id)
      expect(parentView.items[0]?.answerRecordedAt).toBeNumber()
      const childView = yield* service.replies({ callerSessionID: childA })
      expect(childView.complete).toBe(true)
      expect(childView.items.map((row) => row.id)).toEqual([first.signal.id])
      expect(childView.items[0]?.sourceMessageID).toBe("msg_parent_response")
      const otherChild = yield* service.replies({ callerSessionID: childB })
      expect(otherChild.items).toEqual([])
      const otherParent = yield* service.list({ callerSessionID: parentB })
      expect(otherParent.items).toEqual([])
      const denied = yield* service.reply({
        callerSessionID: parentB, questionID: question.signal.id, body: "Unauthorized answer",
      }).pipe(Effect.flip)
      expect(denied._tag).toBe("TaskFeedback.Rejected")
      expect(yield* db.select().from(SwarmTable).all().pipe(Effect.orDie)).toEqual([])
      expect(yield* db.select().from(SwarmMessageTable).all().pipe(Effect.orDie)).toEqual([])
      expect(yield* db.select().from(SwarmMessageDeliveryTable).all().pipe(Effect.orDie)).toEqual([])
    }),
  )

  it.effect("rejects non-question answers, stale parent-child lineage and the root reading child replies", () =>
    Effect.gen(function* () {
      const { parentA, childA } = yield* seed
      const { db } = yield* Database.Service
      const service = yield* TaskFeedback.Service
      const progress = yield* service.append({
        callerSessionID: childA, requestKey: "progress", kind: "progress", body: "Work finished.",
      })
      expect((yield* service.reply({
        callerSessionID: parentA, questionID: progress.signal.id, body: "Incorrect target",
      }).pipe(Effect.flip))._tag).toBe("TaskFeedback.Rejected")
      expect((yield* service.reply({
        callerSessionID: parentA, questionID: "invalid", body: "Incorrect target",
      }).pipe(Effect.flip))._tag).toBe("TaskFeedback.Rejected")
      expect((yield* service.replies({ callerSessionID: parentA }).pipe(Effect.flip))._tag).toBe("TaskFeedback.Rejected")
      // Child cannot reserve the host's answer request-key namespace.
      expect((yield* service.append({
        callerSessionID: childA, requestKey: "answer:reserved", kind: "question", body: "spoof",
      }).pipe(Effect.flip))._tag).toBe("TaskFeedback.Rejected")

      const question = yield* append(childA, "stale", "What now?")
      yield* db.update(SessionTable).set({ time_archived: 123 })
        .where(eq(SessionTable.id, childA)).run().pipe(Effect.orDie)
      expect((yield* service.reply({
        callerSessionID: parentA, questionID: question.signal.id, body: "do not reactivate",
      }).pipe(Effect.flip))._tag).toBe("TaskFeedback.Rejected")
      expect((yield* service.replies({ callerSessionID: childA }).pipe(Effect.flip))._tag).toBe("TaskFeedback.Rejected")
    }),
  )

  it.effect("paginates parent replies by immutable cursor scoped to the original child", () =>
    Effect.gen(function* () {
      const { parentA, childA, childB } = yield* seed
      const service = yield* TaskFeedback.Service
      for (let i = 0; i < 27; i++) {
        const q = yield* append(childA, "question-" + i, "What about issue " + i + "?")
        yield* service.reply({ callerSessionID: parentA, questionID: q.signal.id, body: "Answer " + i })
      }
      const seen: string[] = []
      let cursor: string | undefined
      let firstCursor: string | undefined
      for (let i = 0; i < 10; i++) {
        const page = yield* service.replies({
          callerSessionID: childA, limit: 5, ...(cursor ? { cursor } : {}),
        })
        seen.push(...page.items.map((item) => item.id))
        if (page.complete) break
        expect(page.nextCursor).toBeString()
        if (!firstCursor) firstCursor = page.nextCursor
        cursor = page.nextCursor
      }
      expect(seen).toHaveLength(27)
      expect(new Set(seen).size).toBe(27)
      expect((yield* service.replies({
        callerSessionID: childB, cursor: firstCursor,
      }).pipe(Effect.flip))._tag).toBe("TaskFeedback.Rejected")
      expect((yield* service.list({
        callerSessionID: parentA, cursor: firstCursor,
      }).pipe(Effect.flip))._tag).toBe("TaskFeedback.Rejected")
    }),
  )

  it.effect("projects bounded unanswered child-question IDs without another parent's scope or any message body", () =>
    Effect.gen(function* () {
      const { parentA, parentB, childA, childB } = yield* seed
      const service = yield* TaskFeedback.Service
      const first = yield* append(childA, "question-1", "Sensitive detail for first question")
      const second = yield* append(childA, "question-2", "Sensitive detail for second question")
      const third = yield* append(childA, "question-3", "Sensitive detail for third question")
      const other = yield* append(childB, "question-foreign", "SECRET_FOREIGN")
      const before = yield* service.attention({ callerSessionID: parentA, childSessionID: childA, limit: 2 })
      expect(before.more).toBe(true)
      expect(before.questionIDs).toHaveLength(2)
      expect(JSON.stringify(before)).not.toContain("Sensitive detail")
      expect(JSON.stringify(before)).not.toContain(String(other.signal.id))
      const firstAnswer = yield* service.reply({
        callerSessionID: parentA, questionID: second.signal.id, body: "Answer two",
      })
      const after = yield* service.attention({ callerSessionID: parentA, childSessionID: childA, limit: 3 })
      expect(after.more).toBe(false)
      expect(after.questionIDs.slice().sort()).toEqual([first.signal.id, third.signal.id].sort())
      expect(JSON.stringify(after)).not.toContain(firstAnswer.signal.id)
      const foreign = yield* service.attention({
        callerSessionID: parentB, childSessionID: childA,
      }).pipe(Effect.flip)
      expect(foreign._tag).toBe("TaskFeedback.Rejected")
      const root = yield* service.attention({
        callerSessionID: parentA, childSessionID: parentA,
      }).pipe(Effect.flip)
      expect(root._tag).toBe("TaskFeedback.Rejected")
    }),
  )

  it.effect("batches parent-owned unanswered Task questions across children without leaking forged, foreign, answered or child text", () =>
    Effect.gen(function* () {
      const { parentA, parentB, childA, childB, bare, forged } = yield* seed
      const { db } = yield* Database.Service
      const service = yield* TaskFeedback.Service
      const second = SessionSchema.ID.make("ses_task_feedback_second_direct")
      yield* db.insert(SessionTable).values({
        ...row(second), parent_id: parentA, metadata: meta(parentA),
      }).run().pipe(Effect.orDie)
      const questions: string[] = []
      for (let i = 0; i < 14; i++) {
        const written = yield* append(childA, "batch-first-" + i, "SECRET_FIRST_" + i)
        questions.push(written.signal.id)
      }
      const other = yield* append(second, "batch-second", "SECRET_SECOND_BODY")
      const foreign = yield* append(childB, "batch-foreign", "SECRET_OTHER_PARENT")
      yield* service.reply({
        callerSessionID: parentA, questionID: questions[12]!, body: "parent already answered",
      })

      const snapshot = yield* service.attentionMany({
        callerSessionID: parentA, childSessionIDs: [childA, second, bare, forged, childA], limit: 2,
      })
      expect(snapshot.inspectedTaskChildren).toBe(4)
      expect(snapshot.unavailable).toBe(2)
      expect(snapshot.items.map((x) => x.childSessionID)).toEqual([String(childA), String(second)])
      expect(snapshot.items[0]?.attention.questionIDs).toEqual([questions[13], questions[11]])
      expect(snapshot.items[0]?.attention.more).toBe(true)
      expect(snapshot.items[1]?.attention.questionIDs).toEqual([other.signal.id])
      expect(snapshot.items[1]?.attention.more).toBe(false)
      expect(JSON.stringify(snapshot)).not.toContain("SECRET_")
      expect(JSON.stringify(snapshot)).not.toContain(foreign.signal.id)
      expect(snapshot.items[0]?.attention).toEqual(
        yield* service.attention({ callerSessionID: parentA, childSessionID: childA, limit: 2 }),
      )
      expect(snapshot.items[1]?.attention).toEqual(
        yield* service.attention({ callerSessionID: parentA, childSessionID: second, limit: 2 }),
      )
      const foreignBatch = yield* service.attentionMany({
        callerSessionID: parentA, childSessionIDs: [childA, childB], limit: 2,
      }).pipe(Effect.flip)
      expect(foreignBatch._tag).toBe("TaskFeedback.Rejected")
      const wrongParent = yield* service.attentionMany({
        callerSessionID: parentB, childSessionIDs: [childA], limit: 2,
      }).pipe(Effect.flip)
      expect(wrongParent._tag).toBe("TaskFeedback.Rejected")

      yield* db.update(SessionTable).set({ time_archived: 123 })
        .where(eq(SessionTable.id, second)).run().pipe(Effect.orDie)
      const stale = yield* service.attentionMany({
        callerSessionID: parentA, childSessionIDs: [childA, second], limit: 2,
      })
      expect(stale.unavailable).toBe(1)
      expect(stale.items.map((x) => x.childSessionID)).toEqual([String(childA)])
      expect(JSON.stringify(stale)).not.toContain(other.signal.id)
    }),
  )

  it.effect("recovers bounded unacknowledged finding revisions independently of questions after missed supervisor notices", () =>
    Effect.gen(function* () {
      const { parentA, parentB, childA, childB } = yield* seed
      const service = yield* TaskFeedback.Service
      const { db } = yield* Database.Service
      const sibling = SessionSchema.ID.make("ses_revision_sibling")
      yield* db.insert(SessionTable).values({
        ...row(sibling), parent_id: parentA, metadata: meta(parentA),
      }).run().pipe(Effect.orDie)
      let prior = (yield* service.append({
        callerSessionID: childA, kind: "progress", requestKey: "catchup-root",
        body: "PRIVATE_INITIAL_FINDING",
      })).signal.id
      const revisions: string[] = []
      for (let i = 0; i < 5; i++) {
        const result = yield* service.revise({
          callerSessionID: childA, priorReceiptID: prior,
          body: "PRIVATE_REVISED_FINDING_" + i,
        })
        revisions.push(result.signal.id)
        prior = result.signal.id
      }
      const siblingRoot = yield* service.append({
        callerSessionID: sibling, kind: "progress", requestKey: "sibling-finding",
        body: "PRIVATE_SIBLING_FINDING",
      })
      const siblingRevision = yield* service.revise({
        callerSessionID: sibling, priorReceiptID: siblingRoot.signal.id,
        body: "PRIVATE_SIBLING_CORRECTION",
      })
      const unrelatedRoot = yield* service.append({
        callerSessionID: childB, kind: "progress", requestKey: "foreign-finding",
        body: "PRIVATE_OTHER_PARENT_FINDING",
      })
      const unrelatedRevision = yield* service.revise({
        callerSessionID: childB, priorReceiptID: unrelatedRoot.signal.id,
        body: "PRIVATE_OTHER_PARENT_REVISION",
      })
      const question = yield* append(childA, "independent-question")
      const bounded = yield* service.attentionMany({
        callerSessionID: parentA, childSessionIDs: [childA, sibling], limit: 2,
      })
      const forA = bounded.items.find((item) => item.childSessionID === String(childA))!.attention
      const forSibling = bounded.items.find((item) => item.childSessionID === String(sibling))!.attention
      expect(forA.questionIDs).toEqual([question.signal.id])
      expect(forA.findingRevisionIDs).toHaveLength(2)
      expect(forA.moreFindingRevisions).toBe(true)
      expect(forA.findingRevisionIDs?.every((id) => revisions.includes(id))).toBe(true)
      expect(forSibling.findingRevisionIDs).toEqual([siblingRevision.signal.id])
      expect(forSibling.moreFindingRevisions).toBe(false)
      expect(JSON.stringify(bounded)).not.toContain("PRIVATE_")
      expect(JSON.stringify(bounded)).not.toContain(unrelatedRevision.signal.id)
      const acknowledgedID = forA.findingRevisionIDs![0]!
      yield* service.acknowledge({
        callerSessionID: parentA, receiptID: acknowledgedID,
        sourceMessageID: "msg_parent_reviewed_one_revision",
      })
      const after = yield* service.attention({ callerSessionID: parentA, childSessionID: childA, limit: 10 })
      expect(after.questionIDs).toEqual([question.signal.id])
      expect(after.findingRevisionIDs).toHaveLength(4)
      expect(after.findingRevisionIDs).not.toContain(acknowledgedID)
      expect(after.moreFindingRevisions).toBe(false)
      const foreign = yield* service.attention({
        callerSessionID: parentB, childSessionID: childA,
      }).pipe(Effect.flip)
      expect(foreign._tag).toBe("TaskFeedback.Rejected")
      yield* db.update(SessionTable).set({ time_archived: Date.now() })
        .where(eq(SessionTable.id, sibling)).run().pipe(Effect.orDie)
      const revoked = yield* service.attentionMany({
        callerSessionID: parentA, childSessionIDs: [childA, sibling], limit: 5,
      })
      expect(revoked.unavailable).toBe(1)
      expect(JSON.stringify(revoked)).not.toContain(siblingRevision.signal.id)
      expect(revoked.items[0]?.attention.findingRevisionIDs).not.toContain(acknowledgedID)
    }),
  )

  it.effect("refuses unbounded or malformed Task attention batches before any receipt egress", () =>
    Effect.gen(function* () {
      const { parentA, childA } = yield* seed
      const service = yield* TaskFeedback.Service
      for (const limit of [0, 11]) {
        expect((yield* service.attentionMany({
          callerSessionID: parentA, childSessionIDs: [childA], limit,
        }).pipe(Effect.flip))._tag).toBe("TaskFeedback.Rejected")
      }
      const children = Array.from({ length: 51 }, (_, i) => SessionSchema.ID.make("ses_batch_over_limit_" + i))
      expect((yield* service.attentionMany({
        callerSessionID: parentA, childSessionIDs: children,
      }).pipe(Effect.flip))._tag).toBe("TaskFeedback.Rejected")
      const empty = yield* service.attentionMany({ callerSessionID: parentA, childSessionIDs: [] })
      expect(empty).toEqual({ items: [], inspectedTaskChildren: 0, unavailable: 0 })
    }),
  )

  it.effect("pages many child reports without leaking another parent's children", () =>
    Effect.gen(function* () {
      const { parentA, parentB, childA, childB } = yield* seed
      const service = yield* TaskFeedback.Service
      for (let i = 0; i < 61; i++) {
        yield* service.append({ callerSessionID: childA, kind: "progress", requestKey: "progress-" + i, body: "Finding " + i })
      }
      yield* append(childB, "other-parent-secret", "SECRET_OTHER_PARENT")
      const seen: string[] = []
      let cursor: string | undefined
      for (let n = 0; n < 9; n++) {
        const page = yield* service.list({ callerSessionID: parentA, limit: 9, ...(cursor ? { cursor } : {}) })
        expect(page.items.every((item) => item.parentSessionID === String(parentA))).toBe(true)
        seen.push(...page.items.map((item) => item.id))
        if (page.complete) {
          expect(page.nextCursor).toBeUndefined()
          break
        }
        expect(page.nextCursor).toBeString()
        cursor = page.nextCursor
      }
      expect(seen).toHaveLength(61)
      expect(new Set(seen).size).toBe(61)
      const foreign = yield* service.list({ callerSessionID: parentB, cursor, limit: 9 }).pipe(Effect.flip)
      expect(foreign._tag).toBe("TaskFeedback.Rejected")
      const another = yield* service.list({ callerSessionID: parentB })
      expect(another.items.map((item) => item.body)).toEqual(["SECRET_OTHER_PARENT"])
      const invalid = yield* service.list({ callerSessionID: parentA, cursor: "task-feedback-v1:not-base64" }).pipe(Effect.flip)
      expect(invalid._tag).toBe("TaskFeedback.Rejected")
    }),
  )
})
test("file-backed Task questions, answers, acknowledgments and immutable revisions survive a clean service restart", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "openfork-task-feedback-restart-"))
  const file = path.join(folder, "task-feedback.db")
  try {
    const written = await Effect.runPromise(
      Effect.gen(function* () {
        const { parentA, childA } = yield* seed
        const service = yield* TaskFeedback.Service
        const question = yield* service.append({
          callerSessionID: childA,
          kind: "question",
          requestKey: "recover-after-restart",
          body: "Which result needs re-verification after restarting?",
        })
        const answer = yield* service.reply({
          callerSessionID: parentA,
          questionID: question.signal.id,
          body: "Recheck the actual screenshot bytes; preserve all earlier evidence.",
        })
        const parentAck = yield* service.acknowledge({
          callerSessionID: parentA, receiptID: question.signal.id,
          sourceMessageID: "msg_parent_before_restart", sourceCallID: "call_parent_original_ack",
        })
        const childAck = yield* service.acknowledge({
          callerSessionID: childA, receiptID: answer.signal.id,
          sourceMessageID: "msg_child_before_restart", sourceCallID: "call_child_original_ack",
        })
        expect(parentAck.replayed).toBe(false)
        expect(childAck.replayed).toBe(false)
        const original = yield* service.append({
          callerSessionID: childA, kind: "progress", requestKey: "recover-finding-v1",
          body: "First immutable finding survives restart",
          sourceMessageID: "msg_original_finding_before_restart",
        })
        const revised = yield* service.revise({
          callerSessionID: childA, priorReceiptID: original.signal.id,
          body: "Corrected immutable finding survives restart",
          sourceMessageID: "msg_revised_finding_before_restart",
          sourceCallID: "call_revised_finding_before_restart",
        })
        const revisionAck = yield* service.acknowledge({
          callerSessionID: parentA, receiptID: revised.signal.id,
          sourceMessageID: "msg_ack_revision_before_restart",
        })
        expect(revisionAck.replayed).toBe(false)
        return {
          parentA, childA, questionID: question.signal.id, answerID: answer.signal.id,
          parentAckAt: parentAck.acknowledgment.acknowledgedAt,
          childAckAt: childAck.acknowledgment.acknowledgedAt,
          findingID: original.signal.id, revisionID: revised.signal.id,
          revisionAckAt: revisionAck.acknowledgment.acknowledgedAt,
        }
      }).pipe(Effect.provide(restartLayer(file)), Effect.scoped),
    )
    // The first database's writer and service scope are now fully closed.
    // No in-memory questions, pending maps, or active Session runner survive.
    const recovered = await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* TaskFeedback.Service
        const parent = yield* service.list({ callerSessionID: written.parentA })
        const child = yield* service.replies({ callerSessionID: written.childA })
        const pending = yield* service.attention({
          callerSessionID: written.parentA, childSessionID: written.childA,
        })
        const replay = yield* service.append({
          callerSessionID: written.childA,
          kind: "question", requestKey: "recover-after-restart",
          body: "Which result needs re-verification after restarting?",
        })
        const replyReplay = yield* service.reply({
          callerSessionID: written.parentA,
          questionID: written.questionID,
          body: "Recheck the actual screenshot bytes; preserve all earlier evidence.",
        })
        const parentAck = yield* service.acknowledge({
          callerSessionID: written.parentA, receiptID: written.questionID,
          sourceMessageID: "msg_parent_after_restart", sourceCallID: "call_parent_retry_after_restart",
        })
        const childAck = yield* service.acknowledge({
          callerSessionID: written.childA, receiptID: written.answerID,
          sourceMessageID: "msg_child_after_restart", sourceCallID: "call_child_retry_after_restart",
        })
        const exact = yield* service.get({ callerSessionID: written.parentA, receiptID: written.questionID })
        const originalFinding = yield* service.get({
          callerSessionID: written.parentA, receiptID: written.findingID,
        })
        const latestFinding = yield* service.get({
          callerSessionID: written.parentA, receiptID: written.revisionID,
        })
        const revisedReplay = yield* service.revise({
          callerSessionID: written.childA, priorReceiptID: written.findingID,
          body: "Corrected immutable finding survives restart",
          sourceMessageID: "msg_retry_after_restart_must_not_replace_original",
        })
        const database = (yield* Database.Service).db
        const rows = yield* database.select().from(TaskFeedbackTable).all().pipe(Effect.orDie)
        const acknowledgments = yield* database.select().from(TaskFeedbackAcknowledgmentTable).all().pipe(Effect.orDie)
        return { parent, child, pending, replay, replyReplay, parentAck, childAck, exact, originalFinding, latestFinding, revisedReplay, rows, acknowledgments }
      }).pipe(Effect.provide(restartLayer(file)), Effect.scoped),
    )
    expect(recovered.parent.items).toHaveLength(3)
    expect(recovered.parent.items.map((item) => item.id).sort()).toEqual([
      written.questionID, written.findingID, written.revisionID,
    ].sort())
    expect(recovered.parent.items.find((item) => item.id === written.questionID)?.answerReceiptID).toBe(written.answerID)
    expect(recovered.child.items.map((row) => row.id)).toEqual([written.answerID])
    expect(recovered.pending.questionIDs).toEqual([])
    expect(recovered.replay.replayed).toBe(true)
    expect(recovered.replay.signal.id).toBe(written.questionID)
    expect(recovered.replyReplay.replayed).toBe(true)
    expect(recovered.replyReplay.signal.id).toBe(written.answerID)
    expect(recovered.replyReplay.signal.state).toBe("recipient_acknowledged")
    expect(recovered.replyReplay.signal.acknowledgedAt).toBe(written.childAckAt)
    expect(recovered.replay.signal.state).toBe("recipient_acknowledged")
    expect(recovered.replay.signal.acknowledgedAt).toBe(written.parentAckAt)
    expect(recovered.rows).toHaveLength(4)
    expect(recovered.acknowledgments).toHaveLength(3)
    expect(recovered.parentAck.replayed).toBe(true)
    expect(recovered.childAck.replayed).toBe(true)
    expect(recovered.parentAck.acknowledgment.sourceCallID).toBe("call_parent_original_ack")
    expect(recovered.childAck.acknowledgment.sourceCallID).toBe("call_child_original_ack")
    expect(recovered.exact.acknowledgedAt).toBe(written.parentAckAt)
    expect(recovered.exact.answerAcknowledgedAt).toBe(written.childAckAt)
    expect(recovered.parent.items.find((item) => item.id === written.questionID)?.state).toBe("recipient_acknowledged")
    expect(recovered.child.items[0]?.state).toBe("recipient_acknowledged")
    expect(recovered.originalFinding.body).toBe("First immutable finding survives restart")
    expect(recovered.originalFinding.supersededByReceiptID).toBe(written.revisionID)
    expect(recovered.latestFinding.replyToID).toBe(written.findingID)
    expect(recovered.latestFinding.state).toBe("recipient_acknowledged")
    expect(recovered.latestFinding.acknowledgedAt).toBe(written.revisionAckAt)
    expect(recovered.latestFinding.sourceMessageID).toBe("msg_revised_finding_before_restart")
    expect(recovered.revisedReplay.replayed).toBe(true)
    expect(recovered.revisedReplay.signal.id).toBe(written.revisionID)
    expect(recovered.revisedReplay.signal.sourceCallID).toBe("call_revised_finding_before_restart")
    expect(recovered.revisedReplay.signal.state).toBe("recipient_acknowledged")
    expect(recovered.revisedReplay.signal.acknowledgedAt).toBe(written.revisionAckAt)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})
