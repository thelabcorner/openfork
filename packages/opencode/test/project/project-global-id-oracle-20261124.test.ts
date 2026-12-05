import { $ } from "bun"
import { Database as Sqlite } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { eq } from "drizzle-orm"
import { Cause, Effect, Exit } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Hash } from "@opencode-ai/core/util/hash"
import { Project } from "@/project/project"

const globalID = ProjectV2.ID.global

function graph(filename: string) {
  return AppNodeBuilder.build(
    LayerNode.group([Project.node, Database.node, CrossSpawnSpawner.node]),
    [[Database.node, Database.layerFromPath(filename)]],
  )
}

async function makeFixture() {
  const folder = await mkdtemp(join(tmpdir(), "openfork-project-global-oracle-"))
  const directory = join(folder, "checkout")
  await mkdir(directory)
  return { folder, directory, filename: join(folder, "openfork.db") }
}

test("a missing global project row is not a SELECT error and currentForDirectory does not write it", async () => {
  const fixture = await makeFixture()
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const projects = yield* Project.Service
          const database = yield* Database.Service

          expect(
            yield* database.readDb
              .select()
              .from(ProjectTable)
              .where(eq(ProjectTable.id, globalID))
              .get()
              .pipe(Effect.orDie),
          ).toBeUndefined()

          const current = yield* projects.currentForDirectory(fixture.directory)
          expect(current.id).toBe(globalID)
          expect(current.worktree).toBe("/")

          // The authority read synthesizes the same global projection without
          // registering it. This is the available nonmutating lookup contract.
          expect(
            yield* database.readDb
              .select()
              .from(ProjectTable)
              .where(eq(ProjectTable.id, globalID))
              .get()
              .pipe(Effect.orDie),
          ).toBeUndefined()
        }),
      ).pipe(Effect.provide(graph(fixture.filename))),
    )
  } finally {
    await rm(fixture.folder, { recursive: true, force: true })
  }
}, 30_000)

test("currentForDirectory canonicalizes a filesystem alias without registering it", async () => {
  const fixture = await makeFixture()
  const alias = `${fixture.directory}-alias-${Date.now()}`
  try {
    await symlink(fixture.directory, alias, process.platform === "win32" ? "junction" : "dir")
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const projects = yield* Project.Service
          const database = yield* Database.Service

          const current = yield* projects.currentForDirectory(alias)
          expect(current.id).toBe(globalID)
          expect(current.worktree).toBe("/")
          expect(
            yield* database.readDb
              .select()
              .from(ProjectTable)
              .where(eq(ProjectTable.id, globalID))
              .get()
              .pipe(Effect.orDie),
          ).toBeUndefined()
        }),
      ).pipe(Effect.provide(graph(fixture.filename))),
    )
  } finally {
    await rm(alias, { recursive: true, force: true })
    await rm(fixture.folder, { recursive: true, force: true })
  }
}, 30_000)

test("an ordinary WAL writer does not block the global project read", async () => {
  const fixture = await makeFixture()
  let holder: Sqlite | undefined
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const projects = yield* Project.Service
          const database = yield* Database.Service

          holder = new Sqlite(fixture.filename)
          holder.exec("PRAGMA busy_timeout = 0")
          holder.exec("BEGIN IMMEDIATE")
          expect(
            yield* database.db.get<{ timeout: number }>("PRAGMA busy_timeout").pipe(Effect.orDie),
          ).toEqual({ timeout: 75 })

          // A WAL reader sees the last committed snapshot while a peer holds
          // SQLite's writer slot. The read must not be misdiagnosed as a
          // missing global row or a busy INSERT.
          const current = yield* projects.currentForDirectory(fixture.directory)
          expect(current.id).toBe(globalID)
        }),
      ).pipe(Effect.provide(graph(fixture.filename))),
    )
  } finally {
    try {
      holder?.exec("ROLLBACK")
    } catch {}
    holder?.close()
    await rm(fixture.folder, { recursive: true, force: true })
  }
}, 30_000)

test("the global project registration is the INSERT that waits behind a WAL writer, not the SELECT", async () => {
  const fixture = await makeFixture()
  let holder: Sqlite | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const projects = yield* Project.Service
          const database = yield* Database.Service

          holder = new Sqlite(fixture.filename)
          holder.exec("PRAGMA busy_timeout = 0")
          holder.exec("BEGIN IMMEDIATE")
          let released = false
          timer = setTimeout(() => {
            holder!.exec("COMMIT")
            released = true
          }, 450)

          const began = performance.now()
          const result = yield* projects.fromDirectory(fixture.directory)
          const elapsed = performance.now() - began
          expect(released).toBe(true)
          expect(result.project.id).toBe(globalID)
          expect(elapsed).toBeGreaterThanOrEqual(400)
          expect(elapsed).toBeLessThan(2500)
          expect(
            yield* database.readDb
              .select()
              .from(ProjectTable)
              .where(eq(ProjectTable.id, globalID))
              .get()
              .pipe(Effect.orDie),
          ).toMatchObject({ id: globalID, worktree: "/" })
        }),
      ).pipe(Effect.provide(graph(fixture.filename))),
    )
  } finally {
    if (timer) clearTimeout(timer)
    try {
      holder?.exec("ROLLBACK")
    } catch {}
    holder?.close()
    await rm(fixture.folder, { recursive: true, force: true })
  }
}, 30_000)

test("a legacy previous project row is read without migration, exposing the canonical/durable ID split", async () => {
  const fixture = await makeFixture()
  try {
    await $`git init`.cwd(fixture.directory).quiet()
    await $`git -c user.name=OpenFork -c user.email=test@openfork.dev commit --allow-empty -m seed`.cwd(fixture.directory).quiet()
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const projects = yield* Project.Service
          const database = yield* Database.Service

          const legacy = yield* projects.fromDirectory(fixture.directory)
          expect(legacy.project.id).not.toBe(globalID)
          yield* Effect.promise(() =>
            $`git remote add origin git@github.com:openfork/legacy-read.git`.cwd(fixture.directory).quiet(),
          )
          const canonical = ProjectV2.ID.make(Hash.fast("git-remote:github.com/openfork/legacy-read"))
          expect(canonical).not.toBe(legacy.project.id)

          const current = yield* projects.currentForDirectory(fixture.directory)
          expect(current.id).toBe(canonical)
          expect(current.id).not.toBe(legacy.project.id)

          // The read used the previous durable row but did not migrate it or
          // create the canonical row. A Swarm read keyed only by current.id
          // would miss rows still owned by legacy.project.id.
          expect(
            yield* database.readDb
              .select()
              .from(ProjectTable)
              .where(eq(ProjectTable.id, canonical))
              .get()
              .pipe(Effect.orDie),
          ).toBeUndefined()
          expect(
            yield* database.readDb
              .select()
              .from(ProjectTable)
              .where(eq(ProjectTable.id, legacy.project.id))
              .get()
              .pipe(Effect.orDie),
          ).toMatchObject({ id: legacy.project.id })
        }),
      ).pipe(Effect.provide(graph(fixture.filename))),
    )
  } finally {
    await rm(fixture.folder, { recursive: true, force: true })
  }
}, 30_000)

test("the missing-global-row SELECT succeeds; a broken project table produces the distinct SQL failure", async () => {
  const fixture = await makeFixture()
  let admin: Sqlite | undefined
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const projects = yield* Project.Service
          const database = yield* Database.Service

          expect(
            yield* database.readDb
              .select()
              .from(ProjectTable)
              .where(eq(ProjectTable.id, globalID))
              .get()
              .pipe(Effect.orDie),
          ).toBeUndefined()

          // Prove the oracle can distinguish an absent row from a genuinely
          // failed SELECT. Rename the physical table so the next prepared read
          // fails with SQLite's table-resolution error, not an empty row.
          admin = new Sqlite(fixture.filename)
          admin.exec("PRAGMA busy_timeout = 1000")
          admin.exec("ALTER TABLE project RENAME TO project_global_oracle_removed")
          admin.close()
          admin = undefined

          const exit = yield* projects.currentForDirectory(fixture.directory).pipe(Effect.exit)
          expect(Exit.isFailure(exit)).toBe(true)
          const text = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : ""
          expect(text).toContain("no such table")
          expect(text).toContain("project")
        }),
      ).pipe(Effect.provide(graph(fixture.filename))),
    )
  } finally {
    try {
      admin?.close()
    } catch {}
    await rm(fixture.folder, { recursive: true, force: true })
  }
}, 30_000)
