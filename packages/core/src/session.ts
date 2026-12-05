export * as SessionV2 from "./session"
export * from "./session/schema"

import { DateTime, Effect, Layer, Schema, Context, Scope, Stream } from "effect"
import { ListAnchor } from "@opencode-ai/schema/session"
import { and, asc, desc, eq, gt, isNotNull, isNull, like, lt, or, type SQL } from "drizzle-orm"
import { ProjectV2 } from "./project"
import { WorkspaceV2 } from "./workspace"
import { ModelV2 } from "./model"
import { Location } from "./location"
import { SessionMessage } from "./session/message"
import { SessionMessageProjection } from "./session/message-projection"
import { projectTimelineMessagePage, type TimelineMessagePage } from "./session/message-window"
import { Prompt } from "./session/prompt"
import { PromptInput } from "@opencode-ai/schema/prompt-input"
import { EventV2 } from "./event"
import { Database } from "./database/database"
import type { ScanReadOptions } from "./database/scan-read-pool"
import { SessionProjector } from "./session/projector"
import { SessionMessageTable, SessionTable } from "./session/sql"
import { SessionSchema } from "./session/schema"
import { AbsolutePath, PositiveInt, RelativePath } from "./schema"
import { AgentV2 } from "./agent"
import { SessionV1 } from "./v1/session"
import { InstallationVersion } from "./installation/version"
import { Slug } from "./util/slug"
import { ProjectTable } from "./project/sql"
import path from "path"
import { fromRow } from "./session/info"
import { SessionRunner } from "./session/runner/index"
import { SessionStore } from "./session/store"
import { SessionSearch } from "./session/search"
import { SessionExecution } from "./session/execution"
import { makeGlobalNode } from "./effect/app-node"
import { LocationServiceMap } from "./location-service-map"
import { MessageDecodeError } from "./session/error"
import { SessionEvent } from "./session/event"
import { SessionInput } from "./session/input"
import { SessionTurnProvenance } from "./session/turn-provenance"
import { SessionMetadataOwnership } from "./session/metadata-ownership"
import { Goal } from "./goal"
import { GoalAutomation } from "./goal/automation"
import { SessionTitle } from "./session/title"
import { Snapshot } from "./snapshot"
import { SessionRevert } from "./session/revert"
import { Revert } from "@opencode-ai/schema/revert"
import { FSUtil } from "./fs-util"
import { SessionDurable } from "@opencode-ai/schema/durable-event-manifest"

export const RevertState = Revert.State
export type RevertState = Revert.State

// get project -> project.locations
//
// get all sessions
//

// - by project
//   - by subpath
// - by workspace (home is special)

export { ListAnchor }

const ListInputBase = {
  workspaceID: WorkspaceV2.ID.pipe(Schema.optional),
  roots: Schema.Boolean.pipe(Schema.optional),
  search: Schema.String.pipe(Schema.optional),
  limit: PositiveInt.pipe(Schema.optional),
  order: Schema.Literals(["asc", "desc"]).pipe(Schema.optional),
  anchor: ListAnchor.pipe(Schema.optional),
}

const ListDirectoryInput = Schema.Struct({
  ...ListInputBase,
  directory: AbsolutePath,
})

const ListProjectInput = Schema.Struct({
  ...ListInputBase,
  project: ProjectV2.ID,
  subpath: RelativePath.pipe(Schema.optional),
})

const ListAllInput = Schema.Struct(ListInputBase)

export const ListInput = Schema.Union([ListDirectoryInput, ListProjectInput, ListAllInput])
export type ListInput = typeof ListInput.Type

type CreateInput = {
  id?: SessionSchema.ID
  agent?: AgentV2.ID
  model?: ModelV2.Ref
  location: Location.Ref
}

type CompactInput = {
  sessionID: SessionSchema.ID
  prompt?: Prompt
}

type PromptRequest = {
  id?: SessionMessage.ID
  sessionID: SessionSchema.ID
  prompt: PromptInput.Prompt
  delivery?: SessionInput.Delivery
  resume?: boolean
}

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("Session.NotFoundError", {
  sessionID: SessionSchema.ID,
}) {}

export class OperationUnavailableError extends Schema.TaggedErrorClass<OperationUnavailableError>()(
  "Session.OperationUnavailableError",
  {
    operation: Schema.Literals(["move", "prompt", "shell", "skill", "switchAgent", "compact", "wait"]),
  },
) {}

export { ContextSnapshotDecodeError, MessageDecodeError } from "./session/error"

export class PromptConflictError extends Schema.TaggedErrorClass<PromptConflictError>()("Session.PromptConflictError", {
  sessionID: SessionSchema.ID,
  messageID: SessionMessage.ID,
}) {}
export const MessageNotFoundError = SessionRevert.MessageNotFoundError
export type MessageNotFoundError = SessionRevert.MessageNotFoundError

export type Error = NotFoundError | MessageDecodeError | OperationUnavailableError | PromptConflictError

export interface Interface {
  readonly list: (input?: ListInput) => Effect.Effect<SessionSchema.Info[]>
  readonly search: (
    input: SessionSearch.SearchInput,
  ) => Effect.Effect<SessionSearch.SearchResult, SessionSearch.SearchError>
  readonly create: (input: CreateInput) => Effect.Effect<SessionSchema.Info>
  readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<SessionSchema.Info, NotFoundError>
  /** O(1) durable aggregate-ownership projection; does not expose the V1 metadata compatibility bag. */
  readonly producerOwned: (sessionID: SessionSchema.ID) => Effect.Effect<boolean, NotFoundError>
  readonly messages: (input: {
    sessionID: SessionSchema.ID
    limit?: number
    order?: "asc" | "desc"
    cursor?: {
      id: SessionMessage.ID
      direction: "previous" | "next"
    }
  }) => Effect.Effect<SessionMessage.Message[], NotFoundError | MessageDecodeError>
  /** Bounded presentation projection. Runtime/context consumers must use messages(). */
  readonly timelineMessages: (input: {
    sessionID: SessionSchema.ID
    limit?: number
    order?: "asc" | "desc"
    cursor?: {
      id: SessionMessage.ID
      direction: "previous" | "next"
    }
  }) => Effect.Effect<TimelineMessagePage, NotFoundError | MessageDecodeError>
  readonly message: (input: {
    sessionID: SessionSchema.ID
    messageID: SessionMessage.ID
  }) => Effect.Effect<SessionMessage.Message | undefined>
  readonly context: (
    sessionID: SessionSchema.ID,
  ) => Effect.Effect<SessionMessage.Message[], NotFoundError | MessageDecodeError>
  readonly events: (input: {
    sessionID: SessionSchema.ID
    after?: number
  }) => Stream.Stream<SessionEvent.DurableEvent, NotFoundError>
  readonly history: (input: {
    sessionID: SessionSchema.ID
    after?: number
    limit: number
  }) => Effect.Effect<{ events: ReadonlyArray<SessionEvent.DurableEvent>; hasMore: boolean }, NotFoundError>
  readonly switchAgent: (input: {
    sessionID: SessionSchema.ID
    agent: string
    provenance?: SessionMessage.Provenance
  }) => Effect.Effect<void, NotFoundError>
  readonly switchModel: (input: {
    sessionID: SessionSchema.ID
    model: ModelV2.Ref
    provenance?: SessionMessage.Provenance
  }) => Effect.Effect<void, NotFoundError>
  readonly prompt: (
    input: PromptRequest,
  ) => Effect.Effect<SessionInput.Admitted, NotFoundError | PromptConflictError | OperationUnavailableError>
  /** Trusted host admission. Never expose caller-controlled provenance through the public HTTP prompt contract. */
  readonly hostPrompt: (
    input: PromptRequest,
  ) => Effect.Effect<SessionInput.Admitted, NotFoundError | PromptConflictError | OperationUnavailableError>
  /**
   * Trusted typed host/automatic admission. This is an internal domain seam,
   * not a public caller-controlled provenance surface. `commit` participates in
   * the same durable Session EventV2 transaction as the input projector.
   */
  readonly admitSynthetic: (
    input: SessionInput.SyntheticAdmission & { readonly resume?: boolean },
  ) => Effect.Effect<SessionInput.Entry, NotFoundError | PromptConflictError>
  readonly shell: (input: {
    id?: EventV2.ID
    sessionID: SessionSchema.ID
    command: string
    resume?: boolean
  }) => Effect.Effect<void, OperationUnavailableError>
  readonly skill: (input: {
    id?: EventV2.ID
    sessionID: SessionSchema.ID
    skill: string
    resume?: boolean
  }) => Effect.Effect<void, OperationUnavailableError>
  readonly compact: (input: CompactInput) => Effect.Effect<void, NotFoundError | OperationUnavailableError>
  readonly wait: (id: SessionSchema.ID) => Effect.Effect<void, NotFoundError | OperationUnavailableError>
  readonly active: Effect.Effect<ReadonlySet<SessionSchema.ID>>
  readonly paused: Effect.Effect<ReadonlySet<SessionSchema.ID>>
  /** Pauses a session durably: sets paused_at (with the durable event), interrupts any live drain, and blocks future drains. Idempotent. */
  readonly pause: (sessionID: SessionSchema.ID) => Effect.Effect<void, NotFoundError>
  /**
   * Resumes a paused session: clears paused_at (with the durable event) and
   * wakes the drain so held inputs run. Deliberately NOT the execution-level
   * forced-run resume — an interrupted turn is never auto-retried.
   */
  readonly resume: (sessionID: SessionSchema.ID) => Effect.Effect<void, NotFoundError>
  readonly interrupt: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /** Accepts a title regeneration and runs it in the background through the shared SessionTitle race guards. */
  readonly regenerateTitle: (input: {
    sessionID: SessionSchema.ID
    model?: ModelV2.Ref
    prompt?: string
  }) => Effect.Effect<void, NotFoundError | SessionTitle.UnavailableError>
  readonly revert: {
    readonly stage: (input: {
      sessionID: SessionSchema.ID
      messageID: SessionMessage.ID
      files?: boolean
    }) => Effect.Effect<Revert.State, NotFoundError | MessageNotFoundError | Snapshot.Error>
    readonly clear: (sessionID: SessionSchema.ID) => Effect.Effect<void, NotFoundError | Snapshot.Error>
    readonly commit: (sessionID: SessionSchema.ID) => Effect.Effect<void, NotFoundError>
  }
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/Session") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const db = database.db
    const readDb = database.readDb
    const events = yield* EventV2.Service
    const projects = yield* ProjectV2.Service
    const execution = yield* SessionExecution.Service
    const store = yield* SessionStore.Service
    const goals = yield* Goal.Service
    const goalAutomation = yield* GoalAutomation.Service
    const locations = yield* LocationServiceMap.Service
    const scope = yield* Scope.Scope
    const isDurableSessionEvent = Schema.is(SessionEvent.Durable)

    // Historical FTS backfill writes into the main SQLite file. Even on its
    // own connection it can contend with live app writes and consume enough
    // process time to make the server appear unhealthy, so keep it as an
    // explicit maintenance task instead of automatic startup work.
    if (SessionSearch.automaticBackfillEnabled()) {
      yield* SessionSearch.backfillOnOwnConnection(database.filename).pipe(
        Effect.forkScoped,
        Effect.andThen(Effect.void),
      )
    }

    const requireSession = Effect.fn("V2Session.requireSession")(function* (sessionID: SessionSchema.ID) {
      const session = yield* store.get(sessionID)
      if (!session) return yield* new NotFoundError({ sessionID })
      return session
    })

    const promptInternal = Effect.fn("V2Session.promptInternal")(function* (
      input: PromptRequest,
      provenance: SessionMessage.Provenance,
    ) {
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const session = yield* requireSession(input.sessionID)
          if (session.parentID !== undefined) return yield* new OperationUnavailableError({ operation: "prompt" })
          const prompt = resolvePrompt(input.prompt)
          const messageID = input.id ?? SessionMessage.ID.create()
          const delivery = input.delivery ?? "steer"
          const expected = { sessionID: input.sessionID, prompt, delivery, provenance }
          const admission = yield* SessionInput.admitWithState(db, events, {
            id: messageID,
            sessionID: input.sessionID,
            prompt,
            delivery,
            provenance,
          }).pipe(
            Effect.catchDefect((defect) =>
              defect instanceof SessionInput.LifecycleConflict
                ? new PromptConflictError({ sessionID: input.sessionID, messageID })
                : Effect.die(defect),
            ),
          )
          const admitted = admission.admitted
          if (!SessionInput.equivalent(admitted, expected))
            return yield* new PromptConflictError({ sessionID: input.sessionID, messageID })
          // A real user turn is new information by definition. If the focused
          // Goal was blocked, reopen it at durable admission time so paused or
          // admit-only Sessions get the same semantics as actively running ones.
          if (provenance.owner === "user" && admission.created) {
            // User admission supersedes Goal orchestration immediately, not only
            // when a runner later promotes this input. This matters for paused
            // and resume:false admissions: they must not leave a stale
            // continuation/audit cursor visible or recoverable in the meantime.
            yield* goalAutomation.cancel(input.sessionID)
            yield* goals.reactivateBlockedForSession(input.sessionID)
          }
          // Pause gate: admit-only while paused. Delivery is preserved (S3) —
          // a steer typed while paused promotes ahead of held queues on resume.
          if (input.resume !== false && session.pausedAt === undefined) yield* execution.wake(admitted.sessionID)
          return admitted
        }),
      )
    })

    const readMessages = Effect.fn("V2Session.readMessages")(function* (
      input: Parameters<Interface["messages"]>[0],
      workload: NonNullable<ScanReadOptions["workload"]>,
    ) {
      yield* requireSession(input.sessionID)
      const direction = input.cursor?.direction ?? "next"
      const requestedOrder = input.order ?? "desc"
      const order = direction === "previous" ? (requestedOrder === "asc" ? "desc" : "asc") : requestedOrder
      // Cursor selection and projection sidecar reads share one leased reader.
      // Presentation and canonical history use identical decoding semantics.
      const readPage = (reader: Database.DatabaseShape) => Effect.gen(function* () {
        const anchor = input.cursor
          ? yield* reader
              .select({ seq: SessionMessageTable.seq })
              .from(SessionMessageTable)
              .where(
                and(eq(SessionMessageTable.session_id, input.sessionID), eq(SessionMessageTable.id, input.cursor.id)),
              )
              .get()
              .pipe(Effect.orDie)
          : undefined
        if (input.cursor && !anchor) return []
        const boundary = anchor
          ? order === "asc"
            ? gt(SessionMessageTable.seq, anchor.seq)
            : lt(SessionMessageTable.seq, anchor.seq)
          : undefined
        const where = boundary
          ? and(eq(SessionMessageTable.session_id, input.sessionID), boundary)
          : eq(SessionMessageTable.session_id, input.sessionID)
        const query = reader
          .select()
          .from(SessionMessageTable)
          .where(where)
          .orderBy(order === "asc" ? asc(SessionMessageTable.seq) : desc(SessionMessageTable.seq))
        const rows = yield* (input.limit === undefined ? query.all() : query.limit(input.limit).all()).pipe(
          Effect.orDie,
        )
        return yield* SessionMessageProjection.decodeRows(reader, direction === "previous" ? rows.toReversed() : rows)
      })
      return yield* (database.withScanDb
        ? database.withScanDb(readPage, { admissionTimeoutMs: 30_000, workload })
        : readPage(readDb))
    })

    const result = Service.of({
      create: Effect.fn("V2Session.create")(function* (input) {
        const sessionID = input.id ?? SessionSchema.ID.create()
        const recorded = yield* store.get(sessionID)
        if (recorded) return recorded
        const project = yield* projects.resolve(input.location.directory)
        yield* db
          .insert(ProjectTable)
          .values({ id: project.id, worktree: project.directory, vcs: project.vcs?.type, sandboxes: [] })
          .onConflictDoNothing()
          .run()
          .pipe(Effect.orDie)
        const now = Date.now()
        const info = SessionV1.SessionInfo.make({
          id: sessionID,
          slug: Slug.create(),
          version: InstallationVersion,
          projectID: project.id,
          directory: input.location.directory,
          path: path.relative(project.directory, input.location.directory).replaceAll("\\", "/"),
          workspaceID: input.location.workspaceID ? WorkspaceV2.ID.make(input.location.workspaceID) : undefined,
          title: `New session - ${new Date(now).toISOString()}`,
          agent: input.agent,
          model: input.model
            ? {
                id: ModelV2.ID.make(input.model.id),
                providerID: input.model.providerID,
                accountID: input.model.accountID,
                variant: input.model.variant,
              }
            : undefined,
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: now, updated: now },
        })
        const projected = yield* events
          .publish(SessionV1.Event.Created, { sessionID, info }, { location: input.location })
          .pipe(
            Effect.as({ type: "created" } as const),
            Effect.catchDefect((defect) => {
              if (!(defect instanceof SessionProjector.SessionAlreadyProjected)) {
                return Effect.die(defect)
              }
              // Concurrent creation lost the projection race. The existing Session identity wins.
              return store
                .get(sessionID)
                .pipe(
                  Effect.flatMap((session) =>
                    session ? Effect.succeed({ type: "existing", session } as const) : Effect.die(defect),
                  ),
                )
            }),
          )
        if (projected.type === "existing") return projected.session
        // TODO: Restore recorded sessions onto replacement synchronized workspaces in a future API slice.
        return yield* result.get(sessionID).pipe(Effect.orDie)
      }),
      admitSynthetic: Effect.fn("V2Session.admitSynthetic")(function* (input) {
        const session = yield* requireSession(input.sessionID)
        const admitted = yield* SessionInput.admitSynthetic(db, events, input).pipe(
          Effect.catchDefect((defect) =>
            defect instanceof SessionInput.LifecycleConflict
              ? new PromptConflictError({ sessionID: input.sessionID, messageID: input.id })
              : Effect.die(defect),
          ),
        )
        if (input.resume !== false && session.pausedAt === undefined) yield* execution.wake(input.sessionID)
        return admitted
      }),
      get: requireSession,
      producerOwned: Effect.fn("V2Session.producerOwned")(function* (sessionID) {
        const row = yield* readDb
          .select({ metadata: SessionTable.metadata })
          .from(SessionTable)
          .where(eq(SessionTable.id, sessionID))
          .get()
          .pipe(Effect.orDie)
        if (!row) return yield* new NotFoundError({ sessionID })
        return SessionMetadataOwnership.isProducerOwned(row.metadata ?? undefined)
      }),
      list: Effect.fn("V2Session.list")(function* (input = {}) {
        const direction = input.anchor?.direction ?? "next"
        const requestedOrder = input.order ?? "desc"
        const order = direction === "previous" ? (requestedOrder === "asc" ? "desc" : "asc") : requestedOrder
        const sortColumn = SessionTable.time_created
        const conditions: SQL[] = []
        if ("directory" in input) conditions.push(eq(SessionTable.directory, input.directory))
        if (input.workspaceID) conditions.push(eq(SessionTable.workspace_id, input.workspaceID))
        if ("project" in input) conditions.push(eq(SessionTable.project_id, input.project))
        if (input.roots) conditions.push(isNull(SessionTable.parent_id))
        if (input.search) conditions.push(like(SessionTable.title, `%${input.search}%`))
        if (input.anchor) {
          conditions.push(
            order === "asc"
              ? or(
                  gt(sortColumn, input.anchor.time),
                  and(eq(sortColumn, input.anchor.time), gt(SessionTable.id, input.anchor.id)),
                )!
              : or(
                  lt(sortColumn, input.anchor.time),
                  and(eq(sortColumn, input.anchor.time), lt(SessionTable.id, input.anchor.id)),
                )!,
          )
        }
        const query = readDb
          .select()
          .from(SessionTable)
          .where(conditions.length > 0 ? and(...conditions) : undefined)
          .orderBy(
            order === "asc" ? asc(sortColumn) : desc(sortColumn),
            order === "asc" ? asc(SessionTable.id) : desc(SessionTable.id),
          )
        const rows = yield* (input.limit === undefined ? query.all() : query.limit(input.limit).all()).pipe(
          Effect.orDie,
        )
        return (direction === "previous" ? rows.toReversed() : rows).map((row) => fromRow(row))
      }),
      search: (input) => SessionSearch.search(readDb, input),
      messages: Effect.fn("V2Session.messages")(function* (input) {
        return yield* readMessages(input, "session-history")
      }),
      timelineMessages: Effect.fn("V2Session.timelineMessages")(function* (input) {
        // The public protocol caps presentation pages at 200 messages. Only a
        // newest-first initial page within that envelope may use the reserve;
        // canonical history, cursor continuation and unbounded reads may not.
        const navigation = !input.cursor && input.order !== "asc" && input.limit !== undefined &&
          Number.isSafeInteger(input.limit) && input.limit > 0 && input.limit <= 200
        const messages = yield* readMessages(input, navigation ? "interactive-timeline" : "session-history")
        return projectTimelineMessagePage(messages)
      }),
      message: Effect.fn("V2Session.message")(function* (input) {
        const stored = yield* store.message(input.messageID)
        return stored?.sessionID === input.sessionID ? stored.message : undefined
      }),
      context: Effect.fn("V2Session.context")(function* (sessionID) {
        yield* result.get(sessionID)
        return yield* store.context(sessionID)
      }),
      events: (input) =>
        Stream.unwrap(
          result
            .get(input.sessionID)
            .pipe(Effect.as(events.durable({ aggregateID: input.sessionID, after: input.after }))),
        ).pipe(Stream.filter((event): event is SessionEvent.DurableEvent => isDurableSessionEvent(event))),
      history: Effect.fn("V2Session.history")(function* (input) {
        yield* result.get(input.sessionID)
        return yield* EventV2.readAggregate(readDb, {
          ...input,
          aggregateID: input.sessionID,
          manifest: SessionDurable,
        })
      }),
      prompt: Effect.fn("V2Session.prompt")((input) =>
        promptInternal(input, SessionTurnProvenance.user(SessionTurnProvenance.Source.Prompt)),
      ),
      hostPrompt: Effect.fn("V2Session.hostPrompt")((input) =>
        promptInternal(input, SessionTurnProvenance.host(SessionTurnProvenance.Source.HostPrompt)),
      ),
      shell: Effect.fn("V2Session.shell")(function* () {
        return yield* new OperationUnavailableError({ operation: "shell" })
      }),
      skill: Effect.fn("V2Session.skill")(function* () {
        return yield* new OperationUnavailableError({ operation: "skill" })
      }),
      switchAgent: Effect.fn("V2Session.switchAgent")(function* (input) {
        yield* result.get(input.sessionID)
        yield* events.publish(SessionEvent.AgentSwitched, {
          sessionID: input.sessionID,
          messageID: SessionMessage.ID.create(),
          timestamp: yield* DateTime.now,
          provenance: input.provenance,
          agent: input.agent,
        })
      }),
      switchModel: Effect.fn("V2Session.switchModel")(function* (input) {
        const session = yield* result.get(input.sessionID)
        if (
          session.model?.providerID === input.model.providerID &&
          session.model.id === input.model.id &&
          session.model.accountID === input.model.accountID &&
          (session.model.variant ?? "default") === (input.model.variant ?? "default")
        )
          return
        yield* events.publish(SessionEvent.ModelSwitched, {
          sessionID: input.sessionID,
          messageID: SessionMessage.ID.create(),
          timestamp: yield* DateTime.now,
          provenance: input.provenance,
          model: input.model,
        })
      }),
      compact: Effect.fn("V2Session.compact")(function* (input) {
        yield* result.get(input.sessionID)
        return yield* new OperationUnavailableError({ operation: "compact" })
      }),
      wait: Effect.fn("V2Session.wait")(function* (sessionID) {
        yield* result.get(sessionID)
        return yield* new OperationUnavailableError({ operation: "wait" })
      }),
      active: execution.active,
      paused: readDb
        .select({ id: SessionTable.id })
        .from(SessionTable)
        .where(isNotNull(SessionTable.paused_at))
        .all()
        .pipe(
          Effect.orDie,
          Effect.map((rows) => {
            const paused: ReadonlySet<SessionSchema.ID> = new Set(rows.map((row) => SessionSchema.ID.make(row.id)))
            return paused
          }),
        ),
      pause: Effect.fn("V2Session.pause")(function* (sessionID) {
        yield* result.get(sessionID)
        const row = yield* db
          .select({ pausedAt: SessionTable.paused_at })
          .from(SessionTable)
          .where(eq(SessionTable.id, sessionID))
          .get()
          .pipe(Effect.orDie)
        if (row?.pausedAt !== undefined && row.pausedAt !== null) return
        yield* events.publish(
          SessionEvent.Paused,
          {
            sessionID,
            timestamp: yield* DateTime.now,
          },
          {
            // Atomic with the durable event: a crash between the column write and
            // the event commit cannot desync the fast-read column from the stream.
            commit: () =>
              db
                .update(SessionTable)
                .set({ paused_at: Date.now() })
                .where(eq(SessionTable.id, sessionID))
                .run()
                .pipe(Effect.orDie),
          },
        )
        yield* execution.interrupt(sessionID)
      }),
      resume: Effect.fn("V2Session.resume")(function* (sessionID) {
        yield* result.get(sessionID)
        const row = yield* db
          .select({ pausedAt: SessionTable.paused_at })
          .from(SessionTable)
          .where(eq(SessionTable.id, sessionID))
          .get()
          .pipe(Effect.orDie)
        if (row?.pausedAt === undefined || row.pausedAt === null) return
        yield* events.publish(
          SessionEvent.Resumed,
          {
            sessionID,
            timestamp: yield* DateTime.now,
          },
          {
            commit: () =>
              db
                .update(SessionTable)
                .set({ paused_at: null })
                .where(eq(SessionTable.id, sessionID))
                .run()
                .pipe(Effect.orDie),
          },
        )
        yield* execution.wake(sessionID)
      }),
      interrupt: Effect.fn("V2Session.interrupt")((sessionID) =>
        Effect.uninterruptible(execution.interrupt(sessionID)),
      ),
      regenerateTitle: Effect.fn("V2Session.regenerateTitle")(function* (input) {
        const session = yield* result.get(input.sessionID)
        // Keep the entire Location-provided effect alive inside the global
        // Session service scope. Forking from inside SessionTitle itself would
        // let this provider scope close before the title request completes.
        yield* SessionTitle.Service.use((title) =>
          title.regenerate({ session, prompt: input.prompt, model: input.model }),
        ).pipe(
          Effect.provide(locations.get(session.location)),
          Effect.catch((error) =>
            Effect.logError("Failed to regenerate session title", { sessionID: session.id, error }),
          ),
          Effect.forkIn(scope, { startImmediately: true }),
          Effect.asVoid,
        )
      }),
      revert: {
        stage: Effect.fn("V2Session.revert.stage")(function* (input) {
          const session = yield* result.get(input.sessionID)
          return yield* SessionRevert.stage({ session, messageID: input.messageID, files: input.files }).pipe(
            Effect.provideService(Database.Service, database),
            Effect.provideService(EventV2.Service, events),
            Effect.provide(locations.get(session.location)),
          )
        }),
        clear: Effect.fn("V2Session.revert.clear")(function* (sessionID) {
          const session = yield* result.get(sessionID)
          yield* SessionRevert.clear(session).pipe(
            Effect.provideService(EventV2.Service, events),
            Effect.provide(locations.get(session.location)),
          )
        }),
        commit: Effect.fn("V2Session.revert.commit")(function* (sessionID) {
          const session = yield* result.get(sessionID)
          yield* SessionRevert.commit(session).pipe(Effect.provideService(EventV2.Service, events))
        }),
      },
    })

    return result
  }),
)

const resolvePrompt = (input: PromptInput.Prompt) =>
  Prompt.make({
    text: input.text,
    agents: input.agents,
    files: input.files?.map((file) => {
      const dataMime = file.uri.match(/^data:([^;,]+)[;,]/i)?.[1]
      const target = URL.canParse(file.uri) ? new URL(file.uri).pathname : (file.name ?? file.uri)
      return {
        ...file,
        mime: dataMime ?? (target.endsWith("/") ? "application/x-directory" : FSUtil.mimeType(target)),
      }
    }),
  })

export const node = makeGlobalNode({
  service: Service,
  layer: layer.pipe(Layer.orDie),
  deps: [
    Database.node,
    EventV2.node,
    ProjectV2.node,
    SessionExecution.node,
    SessionStore.node,
    Goal.node,
    GoalAutomation.node,
    LocationServiceMap.node,
    SessionProjector.node,
  ],
})
