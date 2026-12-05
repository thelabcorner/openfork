import { $ } from "bun"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"

const suite =
  process.env["OPENFORK_OXP_ORACLE_ROOT"] ??
  (await fs.mkdtemp(path.join(os.tmpdir(), "openfork-oxp-readonly-child-")))
const configDir = path.join(suite, "config")
const stateDir = path.join(suite, "state")
const dataDir = path.join(suite, "data")
const cacheDir = path.join(suite, "cache")
const homeDir = path.join(suite, "home")
const databasePath = path.join(suite, "oracle.db")

// Hermetic child isolation: set every storage root and the database path before
// importing any src module. The parent test also passes these explicitly and
// verifies the report points at this same file.
await Promise.all(
  [configDir, stateDir, dataDir, cacheDir, homeDir].map((directory) =>
    fs.mkdir(directory, { recursive: true }),
  ),
)
process.env["XDG_CONFIG_HOME"] = configDir
process.env["XDG_STATE_HOME"] = stateDir
process.env["XDG_DATA_HOME"] = dataDir
process.env["XDG_CACHE_HOME"] = cacheDir
process.env["OPENCODE_TEST_HOME"] = homeDir
process.env["OPENCODE_DB"] = databasePath
process.env["OPENCODE_DISABLE_CHANNEL_DB"] = "1"

const { Effect } = await import("effect")
const { eq } = await import("drizzle-orm")
const { AppRuntime } = await import("@/effect/app-runtime")
const { AppNodeBuilder } = await import("@opencode-ai/core/effect/app-node-builder")
const { LayerNode } = await import("@opencode-ai/core/effect/layer-node")
const { Database } = await import("@opencode-ai/core/database/database")
const { Global } = await import("@opencode-ai/core/global")
const { ProjectV2 } = await import("@opencode-ai/core/project")
const { ProjectTable } = await import("@opencode-ai/core/project/sql")
const { OxpConfig } = await import("@/oxp/config")
const { OxpRoot } = await import("@/oxp/root")
const { OxpSchema } = await import("@/oxp/schema")
const { OxpSwarm } = await import("@/oxp/swarm")
const { InstanceStore } = await import("@/project/instance-store")
const { Project } = await import("@/project/project")
const { initProjectors } = await import("@/server/projectors")

initProjectors()

const layer = AppNodeBuilder.build(
  LayerNode.group([OxpSwarm.node, OxpRoot.node, OxpConfig.node]),
  [[Global.node, Global.layerWith({ config: configDir, state: stateDir })]],
)

const database = await AppRuntime.runPromise(Database.Service)
if (database.filename !== databasePath) {
  throw new Error(`AppRuntime database ${database.filename} is not the isolated oracle ${databasePath}`)
}
const projects = await AppRuntime.runPromise(Project.Service)

const report = await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      const swarm = yield* OxpSwarm.Service

      const setup = Effect.gen(function* () {
        yield* database.db
          .run(
            `CREATE TABLE IF NOT EXISTS oracle_project_writes (
              inserts integer NOT NULL,
              updates integer NOT NULL
            )`,
          )
          .pipe(Effect.orDie)
        yield* database.db
          .run(`INSERT INTO oracle_project_writes (inserts, updates) VALUES (0, 0)`)
          .pipe(Effect.orDie)
        yield* database.db
          .run(
            `CREATE TRIGGER IF NOT EXISTS oracle_project_insert
             AFTER INSERT ON project
             BEGIN UPDATE oracle_project_writes SET inserts = inserts + 1; END`,
          )
          .pipe(Effect.orDie)
        yield* database.db
          .run(
            `CREATE TRIGGER IF NOT EXISTS oracle_project_update
             AFTER UPDATE ON project
             BEGIN UPDATE oracle_project_writes SET updates = updates + 1; END`,
          )
          .pipe(Effect.orDie)
      })
      yield* setup

      const reset = Effect.gen(function* () {
        yield* database.db
          .delete(ProjectTable)
          .where(eq(ProjectTable.id, ProjectV2.ID.global))
          .run()
          .pipe(Effect.orDie)
        yield* database.db.run(`UPDATE oracle_project_writes SET inserts = 0, updates = 0`).pipe(Effect.orDie)
      })

      const globalRow = () =>
        database.db
          .select()
          .from(ProjectTable)
          .where(eq(ProjectTable.id, ProjectV2.ID.global))
          .get()
          .pipe(Effect.orDie)

      const writes = () =>
        database.db
          .get<{ inserts: number; updates: number }>(
            `SELECT inserts, updates FROM oracle_project_writes`,
          )
          .pipe(Effect.orDie)

      const directory = path.join(suite, "workspace")
      yield* Effect.promise(() => fs.mkdir(directory, { recursive: true }))
      const root = yield* roots.approve(directory)

      yield* config.setEnabled(false)
      yield* reset
      const authError = yield* swarm
        .execute({ rootID: root.id, action: "list" })
        .pipe(Effect.flip)
      const authSnapshot = { tag: authError._tag, row: yield* globalRow(), writes: yield* writes() }

      yield* config.setEnabled(true)
      yield* config.setGrant({ delegation: "spawn", sessionSupervision: "approved-roots" })
      yield* reset
      const rootError = yield* swarm
        .execute({ rootID: OxpSchema.RootID.make(randomUUID()), action: "list" })
        .pipe(Effect.flip)
      const rootSnapshot = { tag: rootError._tag, row: yield* globalRow(), writes: yield* writes() }

      // Isolate the hidden InstanceStore bootstrap write. This does not use
      // OxpSwarm at all, so the single insert here is Project.fromDirectory
      // reached through InstanceStore.provide/load.
      const bootDirectory = path.join(suite, "instance-boot-only")
      yield* Effect.promise(() => fs.mkdir(bootDirectory, { recursive: true }))
      yield* reset
      yield* Effect.promise(() =>
        AppRuntime.runPromise(
          InstanceStore.Service.use((instances) =>
            instances.provide({ directory: bootDirectory }, Effect.void),
          ),
        ),
      )
      const bootSnapshot = { row: yield* globalRow(), writes: yield* writes() }

      // Proposed narrow fix probe: the existing LoadInput accepts a
      // pre-resolved project/worktree and boot skips Project.fromDirectory.
      // Resolve with currentForDirectory, then enter InstanceStore with the
      // identical read-only Info. This is test-only evidence, not a source fix.
      const readOnlyDirectory = path.join(suite, "read-only-provide")
      yield* Effect.promise(() => fs.mkdir(readOnlyDirectory, { recursive: true }))
      yield* reset
      const readOnlyProject = yield* projects.currentForDirectory(readOnlyDirectory)
      yield* Effect.promise(() =>
        AppRuntime.runPromise(
          InstanceStore.Service.use((instances) =>
            instances.provide(
              { directory: readOnlyDirectory, project: readOnlyProject, worktree: readOnlyProject.worktree },
              Effect.void,
            ),
          ),
        ),
      )
      const readOnlySnapshot = {
        projectID: readOnlyProject.id,
        worktree: readOnlyProject.worktree,
        row: yield* globalRow(),
        writes: yield* writes(),
      }

      const gitDirectory = path.join(suite, "git-read-only")
      yield* Effect.promise(() => fs.mkdir(gitDirectory, { recursive: true }))
      yield* Effect.promise(() => $`git init`.cwd(gitDirectory).quiet())
      yield* Effect.promise(() =>
        $`git -c user.name=OpenFork -c user.email=test@openfork.dev commit --allow-empty -m seed`
          .cwd(gitDirectory)
          .quiet(),
      )
      yield* reset
      const gitProject = yield* projects.currentForDirectory(gitDirectory)
      yield* Effect.promise(() =>
        AppRuntime.runPromise(
          InstanceStore.Service.use((instances) =>
            instances.provide(
              { directory: gitDirectory, project: gitProject, worktree: gitProject.worktree },
              Effect.void,
            ),
          ),
        ),
      )
      const readOnlyGitSnapshot = {
        projectID: gitProject.id,
        worktree: gitProject.worktree,
        row: yield* globalRow(),
        writes: yield* writes(),
      }

      const gitAlias = `${gitDirectory}-alias-${Date.now()}`
      yield* Effect.promise(() =>
        fs.symlink(gitDirectory, gitAlias, process.platform === "win32" ? "junction" : "dir"),
      )
      yield* reset
      const gitAliasProject = yield* projects.currentForDirectory(gitAlias)
      yield* Effect.promise(() =>
        AppRuntime.runPromise(
          InstanceStore.Service.use((instances) =>
            instances.provide(
              { directory: gitAlias, project: gitAliasProject, worktree: gitAliasProject.worktree },
              Effect.void,
            ),
          ),
        ),
      )
      const readOnlyGitAliasSnapshot = {
        projectID: gitAliasProject.id,
        worktree: gitAliasProject.worktree,
        row: yield* globalRow(),
        writes: yield* writes(),
      }

      const concurrentDirectories = Array.from({ length: 6 }, (_, index) =>
        path.join(suite, `read-only-concurrent-${index}`),
      )
      yield* Effect.promise(() =>
        Promise.all(concurrentDirectories.map((directory) => fs.mkdir(directory, { recursive: true }))),
      )
      const concurrentProjects = yield* Effect.forEach(
        concurrentDirectories,
        (directory) => projects.currentForDirectory(directory),
        { concurrency: 6 },
      )
      const concurrentInputs = concurrentProjects.map((project, index) => ({
        directory: concurrentDirectories[index]!,
        project,
        worktree: project.worktree,
      }))
      yield* reset
      yield* Effect.promise(() =>
        AppRuntime.runPromise(
          Effect.gen(function* () {
            const instances = yield* InstanceStore.Service
            yield* Effect.forEach(
              concurrentInputs,
              (input) => instances.provide(input, Effect.void),
              { concurrency: 6 },
            )
          }),
        ),
      )
      const readOnlyConcurrentSnapshot = { writes: yield* writes(), row: yield* globalRow() }

      yield* reset
      const list = yield* swarm.execute({ rootID: root.id, action: "list" })
      const listSnapshot = {
        mutation: list.mutation,
        row: yield* globalRow(),
        writes: yield* writes(),
      }

      // The first list warmed the InstanceStore entry. Clear only the project
      // row, then repeat while the instance is cached: this isolates the
      // explicit swarm.ts:168 Project.fromDirectory writer from the boot writer.
      yield* reset
      const warmList = yield* swarm.execute({ rootID: root.id, action: "list" })
      const warmListSnapshot = {
        mutation: warmList.mutation,
        row: yield* globalRow(),
        writes: yield* writes(),
      }

      // Classify the real SELECT failure separately from a missing global row.
      // The instance is already cached, so this reaches the same inner
      // Project.fromDirectory SELECT/SQL path as the connector error while the
      // missing table forces a deterministic SQLite error.
      let selectFailure: { tag: string; detail: string } | undefined
      yield* database.db.run(`ALTER TABLE project RENAME TO project_oracle_removed`).pipe(Effect.orDie)
      try {
        const failed: object = yield* swarm.execute({ rootID: root.id, action: "list" }).pipe(Effect.flip)
        selectFailure = {
          tag: "_tag" in failed ? String(failed._tag) : failed.constructor?.name ?? "Error",
          detail: "detail" in failed ? String(failed.detail) : failed instanceof Error ? failed.message : String(failed),
        }
      } finally {
        yield* database.db.run(`ALTER TABLE project_oracle_removed RENAME TO project`).pipe(Effect.orDie)
      }

      return {
        filename: database.filename,
        databasePath,
        databaseList: yield* database.db.get("PRAGMA database_list").pipe(Effect.orDie),
        auth: authSnapshot,
        root: rootSnapshot,
        boot: bootSnapshot,
        readOnly: readOnlySnapshot,
        readOnlyGit: readOnlyGitSnapshot,
        readOnlyGitAlias: readOnlyGitAliasSnapshot,
        readOnlyConcurrent: readOnlyConcurrentSnapshot,
        list: listSnapshot,
        warmList: warmListSnapshot,
        selectFailure,
      }
    }),
  ).pipe(Effect.provide(layer)),
)

// The child is a one-shot oracle, not a long-lived host. AppRuntime keeps
// global listeners/workers alive, so publish the report and terminate
// explicitly instead of waiting for the process event loop to drain.
await Bun.write(Bun.stdout, JSON.stringify({ oxpOracle: { ok: true, ...report } }) + "\n")
process.exit(0)
