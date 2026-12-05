import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { OfxpPeer } from "@opencode-ai/core/ofxp-peer"
import { OfxpIdentity } from "@opencode-ai/core/ofxp-peer/identity"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionInspection } from "@opencode-ai/core/session/inspection"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { Ofxp } from "@opencode-ai/schema/ofxp"
import { Permission } from "@/permission"
import { Question } from "@/question"
import { OfxpRoot } from "@/ofxp/root"
import { OfxpRequestSupervision } from "@/ofxp/supervision/request"
import { OfxpSessionControl } from "@/ofxp/supervision/session-control"
import { OxpSessionControl } from "@/oxp/session-control"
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
      realmID: `realm:${label.toLowerCase().replaceAll(" ", "-")}`,
      label,
      publicKeySpki: key.publicKeySpki,
      fingerprint: key.fingerprint,
    } satisfies Ofxp.PeerIdentity,
  }
}

describe("OFXP request supervision adapter", () => {
  it.effect("uses the native Session lifecycle owner with OFXP provenance and a grant-fenced receipt boundary", () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (item) => Effect.promise(() => item[Symbol.asyncDispose]()),
      )
      const approvedPath = path.join(tmp.path, "approved")
      yield* Effect.promise(() => fs.mkdir(approvedPath, { recursive: true }))
      const db = (yield* Database.Service).db
      const peers = yield* OfxpPeer.Service
      const roots = yield* OfxpRoot.Service
      const inspection = yield* SessionInspection.Service
      const remote = identity("Session Controller")
      const trusted = yield* peers.trust({ identity: remote.identity })
      const grant = yield* peers.setGrant({
        peerID: remote.key.peerID,
        expectedRevision: trusted.info.grantRevision,
        grant: { ...Ofxp.DENY_GRANT, sessionSupervision: "approved-roots" },
      })
      const root = yield* roots.approve(remote.key.peerID, approvedPath, "approved", "manual", grant.info.grantRevision)
      yield* db.insert(ProjectTable).values({
        id: ProjectV2.ID.global,
        worktree: AbsolutePath.make(approvedPath),
        sandboxes: [],
      }).run().pipe(Effect.orDie)
      const sessionID = SessionSchema.ID.make("ses_ofxp_control_fixture")
      yield* db.insert(SessionTable).values({
        id: sessionID,
        project_id: ProjectV2.ID.global,
        slug: "control-session",
        directory: approvedPath,
        title: "Control Session",
        version: "test",
        time_created: 1,
        time_updated: 1,
      }).run().pipe(Effect.orDie)

      let observed: OxpSessionControl.Target | undefined
      const control = {
        pause: (target: OxpSessionControl.Target) => Effect.tryPromise({
          try: async () => {
            observed = target
            await target.commitGuard?.()
            await target.commitGuard?.()
          },
          catch: (cause) => cause instanceof Error ? cause : new Error(String(cause)),
        }),
      } as unknown as OxpSessionControl.Interface
      const deps = { peers, roots, inspection, control }
      let receiptStarts = 0
      const result = yield* OfxpSessionControl.execute(
        deps,
        remote.key.peerID,
        { action: "session.pause", rootID: root.id, sessionID },
        undefined,
        () => Effect.sync(() => { receiptStarts++ }),
      )
      expect(JSON.parse(result.output)).toMatchObject({
        action: "session.pause",
        sessionID,
        location: { rootID: root.id, path: "/approved" },
        ok: true,
      })
      expect(observed?.actorSource).toBe("ofxp.supervisor")
      expect(observed?.sessionID).toBe(sessionID)
      expect(receiptStarts).toBe(1)

      const fenced = yield* Effect.exit(OfxpSessionControl.execute(
        {
          ...deps,
          control: {
            pause: (target: OxpSessionControl.Target) => Effect.tryPromise({
              try: async () => { await target.commitGuard?.() },
              catch: (cause) => cause instanceof Error ? cause : new Error(String(cause)),
            }),
          } as unknown as OxpSessionControl.Interface,
        },
        remote.key.peerID,
        { action: "session.pause", rootID: root.id, sessionID },
        undefined,
        () => Effect.gen(function* () {
          receiptStarts++
          yield* peers.setGrant({
            peerID: remote.key.peerID,
            expectedRevision: grant.info.grantRevision,
            grant: { ...Ofxp.DENY_GRANT, sessionSupervision: "none" },
          })
        }),
      ))
      expect(fenced._tag).toBe("Failure")
      expect(receiptStarts).toBe(2)
    }),
  )

  it.effect("routes a remote Session prompt through the native owner under a separate session-control grant", () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (item) => Effect.promise(() => item[Symbol.asyncDispose]()),
      )
      const approvedPath = path.join(tmp.path, "approved")
      yield* Effect.promise(() => fs.mkdir(approvedPath, { recursive: true }))
      const db = (yield* Database.Service).db
      const peers = yield* OfxpPeer.Service
      const roots = yield* OfxpRoot.Service
      const inspection = yield* SessionInspection.Service
      const remote = identity("Prompt Controller")
      const trusted = yield* peers.trust({ identity: remote.identity })
      const grant = yield* peers.setGrant({
        peerID: remote.key.peerID,
        expectedRevision: trusted.info.grantRevision,
        grant: { ...Ofxp.DENY_GRANT, sessionSupervision: "approved-roots", sessionControl: true },
      })
      const root = yield* roots.approve(remote.key.peerID, approvedPath, "approved", "manual", grant.info.grantRevision)
      yield* db.insert(ProjectTable).values({
        id: ProjectV2.ID.global,
        worktree: AbsolutePath.make(approvedPath),
        sandboxes: [],
      }).run().pipe(Effect.orDie)
      const sessionID = SessionSchema.ID.make("ses_ofxp_prompt_fixture")
      yield* db.insert(SessionTable).values({
        id: sessionID,
        project_id: ProjectV2.ID.global,
        slug: "prompt-session",
        directory: approvedPath,
        title: "Prompt Session",
        version: "test",
        time_created: 1,
        time_updated: 1,
      }).run().pipe(Effect.orDie)

      let observed: { target: OxpSessionControl.Target; input: OxpSessionControl.PromptInput } | undefined
      const control = {
        send: (target: OxpSessionControl.Target, input: OxpSessionControl.PromptInput) => Effect.tryPromise({
          try: async () => {
            observed = { target, input }
            await target.commitGuard?.()
            return { admittedMessageID: "msg_ofxp_prompt_fixture", paused: true }
          },
          catch: (cause) => cause instanceof Error ? cause : new Error(String(cause)),
        }),
      } as unknown as OxpSessionControl.Interface
      let receiptStarts = 0
      const result = yield* OfxpSessionControl.execute(
        { peers, roots, inspection, control },
        remote.key.peerID,
        { action: "session.send", rootID: root.id, sessionID, text: "Continue the approved task" },
        undefined,
        () => Effect.sync(() => { receiptStarts++ }),
      )
      expect(JSON.parse(result.output)).toMatchObject({
        action: "session.send",
        sessionID,
        ok: true,
      })
      expect(observed?.input).toEqual({ text: "Continue the approved task", actorRef: `ofxp:${remote.key.peerID}` })
      expect(observed?.target.actorSource).toBe("ofxp.supervisor")
      expect(receiptStarts).toBe(1)

      const waitCancelled = yield* Effect.exit(OfxpSessionControl.execute(
        {
          peers,
          roots,
          inspection,
          control: {
            turn: (target: OxpSessionControl.Target) => Effect.gen(function* () {
              yield* Effect.promise(async () => { await target.commitGuard?.() })
              return yield* Effect.fail(new OxpSessionControl.WaitCancelled("msg_ofxp_turn_wait"))
            }),
          } as unknown as OxpSessionControl.Interface,
        },
        remote.key.peerID,
        { action: "session.turn", rootID: root.id, sessionID, text: "Wait for this exact turn" },
        undefined,
        () => Effect.sync(() => { receiptStarts++ }),
      ))
      expect(waitCancelled._tag).toBe("Failure")
      if (waitCancelled._tag === "Failure") {
        expect(String(waitCancelled.cause)).toContain("was admitted and continues")
      }
      expect(receiptStarts).toBe(2)

      const readOnly = yield* peers.setGrant({
        peerID: remote.key.peerID,
        expectedRevision: grant.info.grantRevision,
        grant: { ...grant.grant, sessionControl: false },
      })
      const denied = yield* Effect.exit(OfxpSessionControl.execute(
        { peers, roots, inspection, control },
        remote.key.peerID,
        { action: "session.send", rootID: root.id, sessionID, text: "Must not be admitted" },
      ))
      expect(denied._tag).toBe("Failure")
      expect(readOnly.grant.sessionControl).toBe(false)
      expect(receiptStarts).toBe(2)
    }),
  )

  it.effect("settles a peer-visible Permission through the native owner with external OFXP attribution and two commit fences", () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (item) => Effect.promise(() => item[Symbol.asyncDispose]()),
      )
      const approvedPath = path.join(tmp.path, "approved")
      yield* Effect.promise(() => fs.mkdir(approvedPath, { recursive: true }))
      const db = (yield* Database.Service).db
      const peers = yield* OfxpPeer.Service
      const roots = yield* OfxpRoot.Service
      const inspection = yield* SessionInspection.Service
      const remote = identity("Permission Request Supervisor")
      const trusted = yield* peers.trust({ identity: remote.identity })
      const grant = yield* peers.setGrant({
        peerID: remote.key.peerID,
        expectedRevision: trusted.info.grantRevision,
        grant: { ...Ofxp.DENY_GRANT, sessionSupervision: "approved-roots", requestSupervision: true },
      })
      const root = yield* roots.approve(remote.key.peerID, approvedPath, "approved", "manual", grant.info.grantRevision)
      yield* db.insert(ProjectTable).values({
        id: ProjectV2.ID.global,
        worktree: AbsolutePath.make(approvedPath),
        sandboxes: [],
      }).run().pipe(Effect.orDie)
      const sessionID = SessionSchema.ID.make("ses_ofxp_request_reply")
      yield* db.insert(SessionTable).values({
        id: sessionID,
        project_id: ProjectV2.ID.global,
        slug: "permission-request-session",
        directory: approvedPath,
        title: "Permission Session",
        version: "test",
        time_created: 1,
        time_updated: 1,
      }).run().pipe(Effect.orDie)

      const requestID = "per_ofxp_request_fixture"
      const request = {
        id: requestID,
        sessionID,
        permission: "read",
        patterns: ["/approved/file"],
        always: ["/approved/file"],
      }
      const calls: string[] = []
      let attribution: unknown
      const permissionService = {
        list: () => Effect.succeed([request]),
        reply: (input: { readonly actor?: unknown }) => Effect.sync(() => {
          calls.push("reply")
          attribution = input.actor
        }),
      }
      const questionService = { list: () => Effect.succeed([]) }
      const runSession: NonNullable<OfxpRequestSupervision.Dependencies["runSession"]> = (target, build) =>
        Effect.promise(() => build()).pipe(
          Effect.flatMap((effect) => effect.pipe(
            Effect.provideService(Permission.Service, permissionService as never),
            Effect.provideService(Question.Service, questionService as never),
          )),
        ) as never
      const deps = { peers, roots, inspection, runSession }
      const result = yield* OfxpRequestSupervision.execute(
        deps,
        remote.key.peerID,
        { action: "request.permission.reply", rootID: root.id, sessionID, requestID, reply: "once" },
        undefined,
        () => Effect.sync(() => calls.push("receipt-started")),
      )
      expect(JSON.parse(result.output)).toMatchObject({ settled: true, sessionID })
      expect(calls).toEqual(["receipt-started", "reply"])
      expect(attribution).toEqual({
        type: "external",
        source: "ofxp.supervisor",
        ref: `ofxp:${remote.key.peerID}`,
      })
    }),
  )

  it.effect("runs only for a Session inside the separately granted root and fences later calls on grant revocation", () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (item) => Effect.promise(() => item[Symbol.asyncDispose]()),
      )
      const approvedPath = path.join(tmp.path, "approved")
      const outsidePath = path.join(tmp.path, "outside")
      yield* Effect.promise(() => Promise.all([
        fs.mkdir(approvedPath, { recursive: true }),
        fs.mkdir(outsidePath, { recursive: true }),
      ]))
      const db = (yield* Database.Service).db
      const peers = yield* OfxpPeer.Service
      const roots = yield* OfxpRoot.Service
      const inspection = yield* SessionInspection.Service
      const remote = identity("Request Supervisor")
      const trusted = yield* peers.trust({ identity: remote.identity })
      const grant = yield* peers.setGrant({
        peerID: remote.key.peerID,
        expectedRevision: trusted.info.grantRevision,
        grant: { ...Ofxp.DENY_GRANT, sessionSupervision: "approved-roots", requestSupervision: true },
      })
      const root = yield* roots.approve(remote.key.peerID, approvedPath, "approved", "manual", grant.info.grantRevision)
      yield* db.insert(ProjectTable).values({
        id: ProjectV2.ID.global,
        worktree: AbsolutePath.make(approvedPath),
        sandboxes: [],
      }).run().pipe(Effect.orDie)
      const sessionID = SessionSchema.ID.make("ses_ofxp_request_approved")
      const outsideID = SessionSchema.ID.make("ses_ofxp_request_outside")
      yield* db.insert(SessionTable).values([
        {
          id: sessionID,
          project_id: ProjectV2.ID.global,
          slug: "approved-request-session",
          directory: approvedPath,
          title: "Approved Session",
          version: "test",
          time_created: 1,
          time_updated: 1,
        },
        {
          id: outsideID,
          project_id: ProjectV2.ID.global,
          slug: "outside-request-session",
          directory: outsidePath,
          title: "Hidden Session",
          version: "test",
          time_created: 2,
          time_updated: 2,
        },
      ]).run().pipe(Effect.orDie)

      let runtimeEntries = 0
      let targetDirectory: string | undefined
      const runSession: NonNullable<OfxpRequestSupervision.Dependencies["runSession"]> = (target) => {
        runtimeEntries++
        targetDirectory = target.directory
        return Effect.succeed({ permissions: [], questions: [], truncated: false }) as never
      }
      const deps = { peers, roots, inspection, runSession }
      const result = yield* OfxpRequestSupervision.execute(
        deps,
        remote.key.peerID,
        { action: "request.list", rootID: root.id, sessionID },
      )
      expect(JSON.parse(result.output)).toMatchObject({
        sessionID,
        location: { rootID: root.id, path: "/approved" },
        permissions: [],
        questions: [],
      })
      expect(result.grantRevision).toBe(grant.info.grantRevision)
      expect(runtimeEntries).toBe(1)
      expect(targetDirectory).toBe(approvedPath)

      const hidden = yield* Effect.exit(OfxpRequestSupervision.execute(
        deps,
        remote.key.peerID,
        { action: "request.list", rootID: root.id, sessionID: outsideID },
      ))
      expect(hidden._tag).toBe("Failure")
      expect(runtimeEntries).toBe(1)

      const revoked = yield* peers.setGrant({
        peerID: remote.key.peerID,
        expectedRevision: grant.info.grantRevision,
        grant: { ...Ofxp.DENY_GRANT, sessionSupervision: "approved-roots", requestSupervision: false },
      })
      const denied = yield* Effect.exit(OfxpRequestSupervision.execute(
        deps,
        remote.key.peerID,
        { action: "request.list", rootID: root.id, sessionID },
      ))
      expect(denied._tag).toBe("Failure")
      expect(revoked.info.grantRevision).toBeGreaterThan(grant.info.grantRevision)
      expect(runtimeEntries).toBe(1)
    }),
  )
})
