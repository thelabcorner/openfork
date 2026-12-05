/**
 * M5 executable parity cell: OFXP peer Session supervision now dispatches
 * session.context / session.recall / session.read through the same domain
 * adapters as native/OXP, peer-authorized per approved root with egress
 * revalidation. Settled-usage telemetry stays host-side for peers.
 */
import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { OfxpPeer } from "@opencode-ai/core/ofxp-peer"
import { OfxpIdentity } from "@opencode-ai/core/ofxp-peer/identity"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionInspection } from "@opencode-ai/core/session/inspection"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { partSearchText } from "@opencode-ai/core/session/search-text"
import {
  MessageTable,
  PartSearchBackfillTable,
  PartTable,
  SearchBackfillTable,
  SessionTable,
} from "@opencode-ai/core/session/sql"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Ofxp } from "@opencode-ai/schema/ofxp"
import { OfxpRoot } from "@/ofxp/root"
import { RecoveryBudget } from "@/session/recovery-budget"
import { eq } from "drizzle-orm"
import { SessionRecoveryBudgetTable } from "@opencode-ai/core/session/sql"
import { OfxpSessionSupervision } from "@/ofxp/supervision/session"
import { tmpdir } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const layer = AppNodeBuilder.build(
  LayerNode.group([Database.node, FSUtil.node, OfxpPeer.node, OfxpRoot.node, SessionInspection.node]),
  [[Database.node, Database.layerFromPath(":memory:")]],
)
const it = testEffect(layer)

function identity(label: string) {
  const key = OfxpIdentity.generateKeyPair()
  return {
    key,
    identity: {
      id: key.peerID,
      realmID: "realm:" + label.toLowerCase().replaceAll(" ", "-"),
      label,
      publicKeySpki: key.publicKeySpki,
      fingerprint: key.fingerprint,
    } satisfies Ofxp.PeerIdentity,
  }
}

const seed = Effect.fnUntraced(function* (
  sessionID: SessionSchema.ID,
  messageID: SessionV1.MessageID,
  partID: SessionV1.PartID,
  text: string,
  created: number,
) {
  const db = (yield* Database.Service).db
  yield* db
    .insert(MessageTable)
    .values({
      id: messageID,
      session_id: sessionID as never,
      time_created: created,
      data: { role: "user", time: { created } } as never,
    })
    .run()
    .pipe(Effect.orDie)
  const part = SessionV1.TextPart.make({
    id: partID,
    sessionID,
    messageID,
    type: "text",
    text,
    time: { start: created },
  })
  yield* db
    .insert(PartTable)
    .values({
      id: partID,
      message_id: messageID,
      session_id: sessionID as never,
      time_created: created,
      data: { type: "text", text, time: { start: created } } as never,
      search_text: partSearchText(part),
    })
    .run()
    .pipe(Effect.orDie)
})

describe("OFXP Session recovery supervision adapter", () => {
  it.effect("executes context/recall/read for an approved-root Session and denies out-of-root targets", () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (item) => Effect.promise(() => item[Symbol.asyncDispose]()),
      )
      const repo = path.join(tmp.path, "repo")
      const outside = path.join(tmp.path, "outside")
      const project = path.join(repo, "project")
      yield* Effect.promise(() =>
        Promise.all([fs.mkdir(project, { recursive: true }), fs.mkdir(outside, { recursive: true })]),
      )

      const db = (yield* Database.Service).db
      const peers = yield* OfxpPeer.Service
      const roots = yield* OfxpRoot.Service
      const inspection = yield* SessionInspection.Service
      const remote = identity("Session Recovery Reader")
      const trusted = yield* peers.trust({ identity: remote.identity })
      const granted = yield* peers.setGrant({
        peerID: remote.key.peerID,
        expectedRevision: trusted.info.grantRevision,
        grant: { ...Ofxp.DENY_GRANT, sessionSupervision: "approved-roots" },
      })
      yield* roots.approve(remote.key.peerID, repo, "repo", "manual", granted.info.grantRevision)
      yield* db
        .insert(ProjectTable)
        .values({ id: ProjectV2.ID.global, worktree: AbsolutePath.make(repo), sandboxes: [] })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)

      const approvedID = SessionSchema.ID.make("ses_ofxp_recovery_approved")
      const outsideID = SessionSchema.ID.make("ses_ofxp_recovery_outside")
      yield* db
        .insert(SessionTable)
        .values([
          {
            id: approvedID,
            project_id: ProjectV2.ID.global,
            slug: "recovery-approved",
            directory: project,
            title: "Approved recovery session",
            version: "test",
            tokens_input: 10,
            tokens_output: 5,
            cost: 0.5,
            time_created: 100,
            time_updated: 100,
          },
          {
            id: outsideID,
            project_id: ProjectV2.ID.global,
            slug: "recovery-outside",
            directory: outside,
            title: "Outside recovery session",
            version: "test",
            time_created: 200,
            time_updated: 200,
          },
        ])
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SearchBackfillTable)
        .values({ id: 1, watermark_rowid: -1, done: 1 })
        .onConflictDoUpdate({ target: SearchBackfillTable.id, set: { done: 1 } })
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(PartSearchBackfillTable)
        .values({ id: 1, watermark_rowid: -1, done: 1 })
        .onConflictDoUpdate({ target: PartSearchBackfillTable.id, set: { done: 1 } })
        .run()
        .pipe(Effect.orDie)
      yield* seed(
        approvedID,
        SessionV1.MessageID.make("msg_ofxp_recovery_u0"),
        SessionV1.PartID.make("prt_ofxp_recovery_u0"),
        "M5-CONSTRAINT: never modify the authorization rules",
        100,
      )
      yield* seed(
        outsideID,
        SessionV1.MessageID.make("msg_ofxp_recovery_out"),
        SessionV1.PartID.make("prt_ofxp_recovery_out"),
        "M5-CONSTRAINT: outside evidence",
        200,
      )

      const deps = { peers, roots, inspection, db }

      // Child inventory parity: complete keyset traversal stays stable when a
      // worker is reprompted, never leaks out-of-root row IDs, and binds a
      // cursor to this exact parent and sort order.
      const visibleChildren = Array.from({ length: 6 }, (_, i) => SessionSchema.ID.make(`ses_ofxp_recovery_child_${i}`))
      const hiddenChild = SessionSchema.ID.make("ses_ofxp_recovery_child_hidden")
      yield* db.insert(SessionTable).values([
        ...visibleChildren.map((id, i) => ({
          id, project_id: ProjectV2.ID.global, slug: "child-" + i,
          directory: project, title: "Visible child " + i,
          parent_id: approvedID, version: "test",
          time_created: 1000 + i, time_updated: 2000 + i,
        })),
        {
          id: hiddenChild, project_id: ProjectV2.ID.global, slug: "hidden-child",
          directory: outside, title: "HIDDEN-CHILD-SECRET",
          parent_id: approvedID, version: "test",
          time_created: 1009, time_updated: 2009,
        },
      ]).run().pipe(Effect.orDie)

      const foundChildren: string[] = []
      let childCursor: string | undefined
      let firstChildCursor: string | undefined
      for (let n = 0; n < 10; n++) {
        const page = yield* OfxpSessionSupervision.execute(deps, remote.key.peerID, {
          action: "session.children", sessionID: approvedID, limit: 2,
          order: "created", ...(childCursor ? { cursor: childCursor } : {}),
        })
        const data = JSON.parse(page.output) as {
          children: Array<{ id: string }>; nextCursor?: string; truncated: boolean; order: string
        }
        expect(data.order).toBe("session_created_desc")
        expect(page.output).not.toContain("HIDDEN-CHILD-SECRET")
        expect(page.output).not.toContain(String(hiddenChild))
        foundChildren.push(...data.children.map((row) => row.id))
        if (!data.nextCursor) {
          expect(data.truncated).toBe(false)
          break
        }
        if (n === 0) {
          firstChildCursor = data.nextCursor
          // Mutating a not-yet-retrieved child's updatedAt must NOT skip it
          // when the caller chose immutable creation-order traversal.
          yield* db.update(SessionTable).set({ time_updated: 999_999 })
            .where(eq(SessionTable.id, visibleChildren[0]!)).run().pipe(Effect.orDie)
        }
        childCursor = data.nextCursor
      }
      expect(foundChildren.slice().sort()).toEqual(visibleChildren.map(String).sort())
      expect(new Set(foundChildren).size).toBe(visibleChildren.length)
      expect(firstChildCursor).toBeString()
      const crossOrder = yield* OfxpSessionSupervision.execute(deps, remote.key.peerID, {
        action: "session.children", sessionID: approvedID, limit: 2,
        order: "recent", cursor: firstChildCursor,
      }).pipe(Effect.flip)
      expect(crossOrder._tag).toBe("Exchange.InvalidArgument")
      const crossParent = yield* OfxpSessionSupervision.execute(deps, remote.key.peerID, {
        action: "session.children", sessionID: visibleChildren[0]!, limit: 2,
        order: "created", cursor: firstChildCursor,
      }).pipe(Effect.flip)
      expect(crossParent._tag).toBe("Exchange.InvalidArgument")

      // ---- context: session-scoped recovery view, usage fields distinct ----
      const context = yield* OfxpSessionSupervision.execute(deps, remote.key.peerID, {
        action: "session.context",
        sessionID: approvedID,
      })
      const contextData = JSON.parse(context.output) as {
        sessionID: string
        usage: { cumulativeUsage: { input: number } | null; lastSettledContext: unknown; activeContext: { status: string } }
        history: { messageCount: number }
        effective: { fidelity: string; tail: unknown[] }
      }
      expect(contextData.sessionID).toBe(String(approvedID))
      expect(contextData.usage.cumulativeUsage?.input).toBe(10)
      expect(contextData.usage.lastSettledContext).toBeNull()
      expect(contextData.usage.activeContext.status).toBe("unavailable")
      expect(contextData.history.messageCount).toBeGreaterThan(0)

      // ---- recall: scoped evidence with fidelity labels ----
      const recall = yield* OfxpSessionSupervision.execute(deps, remote.key.peerID, {
        action: "session.recall",
        sessionID: approvedID,
        mode: "search",
        search: "authorization",
      })
      const recallData = JSON.parse(recall.output) as {
        hits: Array<{ messageID: string; partID?: string; fidelity: string; snippet: string }>
      }
      const hit = recallData.hits.find((item) => item.messageID === "msg_ofxp_recovery_u0")
      expect(hit).toBeDefined()
      expect(hit!.partID).toBe("prt_ofxp_recovery_u0")
      expect(hit!.fidelity).toBe("bounded-index-projection")

      // ---- read: original bytes by exact locator ----
      const read = yield* OfxpSessionSupervision.execute(deps, remote.key.peerID, {
        action: "session.read",
        sessionID: approvedID,
        messageID: "msg_ofxp_recovery_u0",
        partID: "prt_ofxp_recovery_u0",
        maxBytes: 8192,
      })
      const readData = JSON.parse(read.output) as { fidelity: string; text?: string; bytesReturned: number }
      expect(readData.fidelity).toBe("original")
      expect(readData.text).toContain("M5-CONSTRAINT")
      expect(readData.bytesReturned).toBeLessThanOrEqual(32 * 1024)

      // ---- budget: a peer has no native caller Session. A 32 KiB page is
      // admissible under the explicit per-invocation peer ceiling; the peer
      // must never consume the inspected worker's cumulative budget.
      yield* seed(
        approvedID,
        SessionV1.MessageID.make("msg_ofxp_budget_big"),
        SessionV1.PartID.make("prt_ofxp_budget_big"),
        "B".repeat(40_000),
        300,
      )
      const largeRead = yield* OfxpSessionSupervision.execute(deps, remote.key.peerID, {
        action: "session.read",
        sessionID: approvedID,
        messageID: "msg_ofxp_budget_big",
        partID: "prt_ofxp_budget_big",
        maxBytes: 32 * 1024,
      })
      const recovered = JSON.parse(largeRead.output) as {
        sessionID: string
        text?: string
        fidelity?: string
      }
      expect(recovered.fidelity).toBe("original")
      expect(recovered.text).toContain("B".repeat(512))
      expect(Buffer.byteLength(largeRead.output, "utf8")).toBeLessThanOrEqual(RecoveryBudget.INVOCATION_LIMIT_BYTES)

      // ---- out-of-root target: denied exactly like the other supervision actions ----
      for (const action of ["session.context", "session.recall", "session.read"] as const) {
        const denied = yield* OfxpSessionSupervision.execute(deps, remote.key.peerID, {
          action,
          sessionID: outsideID,
          ...(action === "session.read" ? { messageID: "msg_ofxp_recovery_out" } : {}),
          ...(action === "session.recall" ? { mode: "search" as const, search: "outside" } : {}),
        }).pipe(Effect.flip)
        expect(String((denied as { _tag?: string })._tag ?? denied)).toContain("Exchange")
      }

      // ---- missing sessionID stays invalid (no peer self alias) ----
      const missing = yield* OfxpSessionSupervision.execute(deps, remote.key.peerID, {
        action: "session.context",
      }).pipe(Effect.flip)
      expect(String((missing as { detail?: string }).detail ?? missing)).toContain("requires sessionID")
    }),
  )

  it.effect("peer reads neither consume nor reset the inspected Session's exhausted native budget", () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (item) => Effect.promise(() => item[Symbol.asyncDispose]()),
      )
      const repo = path.join(tmp.path, "repo")
      const project = path.join(repo, "project")
      yield* Effect.promise(() => fs.mkdir(project, { recursive: true }))

      const db = (yield* Database.Service).db
      const peers = yield* OfxpPeer.Service
      const roots = yield* OfxpRoot.Service
      const inspection = yield* SessionInspection.Service
      const remote = identity("Durable Budget Reader")
      const trusted = yield* peers.trust({ identity: remote.identity })
      const granted = yield* peers.setGrant({
        peerID: remote.key.peerID,
        expectedRevision: trusted.info.grantRevision,
        grant: { ...Ofxp.DENY_GRANT, sessionSupervision: "approved-roots" },
      })
      yield* roots.approve(remote.key.peerID, repo, "repo", "manual", granted.info.grantRevision)
      yield* db
        .insert(ProjectTable)
        .values({ id: ProjectV2.ID.global, worktree: AbsolutePath.make(repo), sandboxes: [] })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      const approvedID = SessionSchema.ID.make("ses_ofxp_budget_epoch")
      yield* db
        .insert(SessionTable)
        .values({
          id: approvedID,
          project_id: ProjectV2.ID.global,
          slug: "ofxp-budget-epoch",
          directory: project,
          title: "OFXP budget epoch",
          version: "test",
          time_created: 100,
          time_updated: 100,
        })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      yield* seed(
        approvedID,
        SessionV1.MessageID.make("msg_ofxp_budget_small"),
        SessionV1.PartID.make("prt_ofxp_budget_small"),
        "small durable evidence",
        110,
      )
      const deps = { peers, roots, inspection, db }
      const read = () =>
        OfxpSessionSupervision.execute(deps, remote.key.peerID, {
          action: "session.read",
          sessionID: approvedID,
          messageID: "msg_ofxp_budget_small",
          partID: "prt_ofxp_budget_small",
          maxBytes: 2048,
        })
      const rows = () =>
        db
          .select()
          .from(SessionRecoveryBudgetTable)
          .where(eq(SessionRecoveryBudgetTable.session_id, approvedID))
          .all()
          .pipe(Effect.orDie)

      // The inspected Session has ALREADY exhausted its own admitted
      // source-recovery budget. The peer must not inherit this refusal.
      yield* db.insert(SessionRecoveryBudgetTable).values({
        id: `${approvedID}\u0000none`,
        session_id: approvedID,
        boundary: "none",
        limit_bytes: RecoveryBudget.DEFAULT_LIMIT_BYTES,
        used_bytes: RecoveryBudget.DEFAULT_LIMIT_BYTES,
        updated_at: 100,
      }).run().pipe(Effect.orDie)

      const firstRead = yield* read()
      expect((JSON.parse(firstRead.output) as { fidelity?: string }).fidelity).toBe("original")
      const first = yield* rows()
      expect(first).toHaveLength(1)
      expect(first[0]!.used_bytes).toBe(RecoveryBudget.DEFAULT_LIMIT_BYTES)
      yield* read()
      const second = yield* rows()
      expect(second).toHaveLength(1)
      expect(second[0]!.used_bytes).toBe(first[0]!.used_bytes)

      const marker = SessionV1.MessageID.make("msg_ofxp_epoch_marker")
      yield* db
        .insert(MessageTable)
        .values({
          id: marker,
          session_id: approvedID as never,
          time_created: 300,
          data: { role: "user", time: { created: 300 } } as never,
        })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(PartTable)
        .values({
          id: "prt_ofxp_epoch_marker" as never,
          message_id: marker,
          session_id: approvedID as never,
          time_created: 300,
          context_compaction: true,
          data: { type: "compaction", pending: false, checkpoint_message_id: "msg_ofxp_epoch_summary" } as never,
          search_text: "",
        })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      const summary = SessionV1.MessageID.make("msg_ofxp_epoch_summary")
      yield* db
        .insert(MessageTable)
        .values({
          id: summary,
          session_id: approvedID as never,
          time_created: 301,
          data: { role: "assistant", parentID: marker, summary: true, finish: "stop", time: { created: 301 } } as never,
        })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(PartTable)
        .values({
          id: "prt_ofxp_epoch_summary" as never,
          message_id: summary,
          session_id: approvedID as never,
          time_created: 301,
          data: { type: "text", text: "checkpoint summary", time: { start: 301 } } as never,
          search_text: "",
        })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)

      yield* read()
      const afterReset = yield* rows()
      expect(afterReset).toHaveLength(1)
      expect(afterReset[0]!.used_bytes).toBe(RecoveryBudget.DEFAULT_LIMIT_BYTES)
    }),
  )
})
