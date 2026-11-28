import { describe, expect } from "bun:test"
import { $ } from "bun"
import fs from "fs/promises"
import path from "path"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import { MoveSession } from "@opencode-ai/core/control-plane/move-session"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { Project } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { ProjectDirectories } from "@opencode-ai/core/project/directories"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { SessionStore } from "@opencode-ai/core/session/store"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      MoveSession.node,
      Database.node,
      EventV2.node,
      ProjectDirectories.node,
      Project.node,
      SessionProjector.node,
      SessionStore.node,
    ]),
  ),
)

function abs(input: string) {
  return AbsolutePath.make(input)
}

async function initRepo(directory: string) {
  await $`git init`.cwd(directory).quiet()
  await $`git config core.autocrlf false`.cwd(directory).quiet()
  await $`git config core.fsmonitor false`.cwd(directory).quiet()
  await $`git config commit.gpgsign false`.cwd(directory).quiet()
  await $`git config user.email test@opencode.test`.cwd(directory).quiet()
  await $`git config user.name Test`.cwd(directory).quiet()
  await fs.writeFile(path.join(directory, "tracked.txt"), "initial\n")
  await $`git add tracked.txt`.cwd(directory).quiet()
  await $`git commit -m root`.cwd(directory).quiet()
}

describe("MoveSession", () => {
  it.live("moves session changes to another project directory", () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      yield* Effect.promise(() => initRepo(root.path))
      const source = abs(yield* Effect.promise(() => fs.realpath(root.path)))
      const destination = abs(`${root.path}-move-destination`)
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => fs.rm(destination, { recursive: true, force: true })).pipe(Effect.ignore),
      )
      yield* Effect.promise(() => $`git worktree add --detach ${destination} HEAD`.cwd(root.path).quiet())
      const moved = abs(yield* Effect.promise(() => fs.realpath(destination)))
      yield* Effect.promise(() => fs.writeFile(path.join(source, "tracked.txt"), "changed\n"))
      yield* Effect.promise(() => fs.writeFile(path.join(source, "untracked.txt"), "new\n"))

      const projectID = (yield* Project.Service.use((service) => service.resolve(source))).id
      const sessionID = SessionV2.ID.make("ses_move")
      const { db } = yield* Database.Service
      yield* db
        .insert(ProjectTable)
        .values({ id: projectID, worktree: source, sandboxes: [], time_created: 1, time_updated: 1 })
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: projectID,
          slug: "move",
          directory: source,
          title: "move",
          version: "test",
          time_created: 1,
          time_updated: 1,
        })
        .run()
        .pipe(Effect.orDie)

      yield* MoveSession.Service.use((service) =>
        service.moveSession({ sessionID, destination: { directory: moved }, moveChanges: true }),
      )

      expect(yield* Effect.promise(() => fs.readFile(path.join(moved, "tracked.txt"), "utf8"))).toBe("changed\n")
      expect(yield* Effect.promise(() => fs.readFile(path.join(moved, "untracked.txt"), "utf8"))).toBe("new\n")
      expect(yield* Effect.promise(() => fs.readFile(path.join(source, "tracked.txt"), "utf8"))).toBe("initial\n")
      expect(yield* Effect.promise(() => Bun.file(path.join(source, "untracked.txt")).exists())).toBe(false)
      expect(
        yield* db
          .select({ directory: SessionTable.directory, path: SessionTable.path })
          .from(SessionTable)
          .where(eq(SessionTable.id, sessionID))
          .get(),
      ).toEqual({ directory: moved, path: "" })
    }),
  )

  it.live("moves within a checkout without transferring existing changes", () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      yield* Effect.promise(() => initRepo(root.path))
      const source = abs(yield* Effect.promise(() => fs.realpath(root.path)))
      const destination = abs(path.join(source, "packages"))
      yield* Effect.promise(() => fs.mkdir(destination))
      yield* Effect.promise(() => fs.writeFile(path.join(source, "tracked.txt"), "changed\n"))
      yield* Effect.promise(() => fs.writeFile(path.join(source, "untracked.txt"), "new\n"))

      const projectID = (yield* Project.Service.use((service) => service.resolve(source))).id
      const sessionID = SessionV2.ID.make("ses_move_nested")
      const childID = SessionV2.ID.make("ses_move_nested_child")
      const { db } = yield* Database.Service
      yield* db
        .insert(ProjectTable)
        .values({ id: projectID, worktree: source, sandboxes: [], time_created: 1, time_updated: 1 })
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: projectID,
          slug: "move-nested",
          directory: source,
          title: "move nested",
          version: "test",
          time_created: 1,
          time_updated: 1,
        })
        .run()
        .pipe(Effect.orDie)

      // The parent owns the working-tree patch. The child must follow the
      // destination without replaying/discarding the same patch a second time.
      yield* db.insert(SessionTable).values({
        id: childID,
        parent_id: sessionID,
        project_id: projectID,
        slug: "move-nested-child",
        directory: source,
        title: "move nested child",
        version: "test",
        time_created: 1,
        time_updated: 1,
      }).run().pipe(Effect.orDie)

      yield* MoveSession.Service.use((service) =>
        service.moveSession({ sessionID, destination: { directory: destination }, moveChanges: true }),
      )

      expect(yield* Effect.promise(() => fs.readFile(path.join(source, "tracked.txt"), "utf8"))).toBe("changed\n")
      expect(yield* Effect.promise(() => fs.readFile(path.join(source, "untracked.txt"), "utf8"))).toBe("new\n")
      expect(
        yield* db
          .select({ directory: SessionTable.directory, path: SessionTable.path })
          .from(SessionTable)
          .where(eq(SessionTable.id, sessionID))
          .get(),
      ).toEqual({ directory: destination, path: "packages" })
      expect(yield* db.select({ directory: SessionTable.directory, path: SessionTable.path })
        .from(SessionTable).where(eq(SessionTable.id, childID)).get()).toEqual({
        directory: destination, path: "packages",
      })
    }),
  )

  it.live("moves nested session changes without cleaning unrelated files", () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      yield* Effect.promise(() => initRepo(root.path))
      const source = abs(yield* Effect.promise(() => fs.realpath(root.path)))
      const sourceDirectory = abs(path.join(source, "packages"))
      yield* Effect.promise(() => fs.mkdir(sourceDirectory))
      yield* Effect.promise(() => fs.writeFile(path.join(sourceDirectory, "tracked.txt"), "initial\n"))
      yield* Effect.promise(() => fs.writeFile(path.join(sourceDirectory, "staged.txt"), "initial\n"))
      yield* Effect.promise(() => $`git add packages/tracked.txt packages/staged.txt`.cwd(source).quiet())
      yield* Effect.promise(() => $`git commit -m packages`.cwd(source).quiet())
      const destination = abs(`${root.path}-move-nested-destination`)
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => fs.rm(destination, { recursive: true, force: true })).pipe(Effect.ignore),
      )
      yield* Effect.promise(() => $`git worktree add --detach ${destination} HEAD`.cwd(source).quiet())
      const moved = abs(path.join(yield* Effect.promise(() => fs.realpath(destination)), "packages"))
      yield* Effect.promise(() => fs.writeFile(path.join(sourceDirectory, "tracked.txt"), "changed\n"))
      yield* Effect.promise(() => fs.writeFile(path.join(sourceDirectory, "staged.txt"), "staged\n"))
      yield* Effect.promise(() => $`git add packages/staged.txt`.cwd(source).quiet())
      yield* Effect.promise(() => fs.writeFile(path.join(sourceDirectory, "untracked.txt"), "new\n"))
      yield* Effect.promise(() => fs.writeFile(path.join(source, "tracked.txt"), "unrelated\n"))
      yield* Effect.promise(() => fs.writeFile(path.join(source, "untracked.txt"), "unrelated\n"))

      const projectID = (yield* Project.Service.use((service) => service.resolve(source))).id
      const sessionID = SessionV2.ID.make("ses_move_nested_checkout")
      const { db } = yield* Database.Service
      yield* db
        .insert(ProjectTable)
        .values({ id: projectID, worktree: source, sandboxes: [], time_created: 1, time_updated: 1 })
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: projectID,
          slug: "move-nested-checkout",
          directory: sourceDirectory,
          title: "move nested checkout",
          version: "test",
          time_created: 1,
          time_updated: 1,
        })
        .run()
        .pipe(Effect.orDie)

      yield* MoveSession.Service.use((service) =>
        service.moveSession({ sessionID, destination: { directory: moved }, moveChanges: true }),
      )

      expect(yield* Effect.promise(() => fs.readFile(path.join(moved, "tracked.txt"), "utf8"))).toBe("changed\n")
      expect(yield* Effect.promise(() => fs.readFile(path.join(moved, "staged.txt"), "utf8"))).toBe("staged\n")
      expect(yield* Effect.promise(() => fs.readFile(path.join(moved, "untracked.txt"), "utf8"))).toBe("new\n")
      expect(yield* Effect.promise(() => fs.readFile(path.join(sourceDirectory, "tracked.txt"), "utf8"))).toBe(
        "initial\n",
      )
      expect(yield* Effect.promise(() => Bun.file(path.join(sourceDirectory, "untracked.txt")).exists())).toBe(false)
      expect(yield* Effect.promise(() => fs.readFile(path.join(sourceDirectory, "staged.txt"), "utf8"))).toBe(
        "staged\n",
      )
      expect(yield* Effect.promise(() => $`git status --porcelain -- packages/staged.txt`.cwd(source).text())).toBe(
        "M  packages/staged.txt\n",
      )
      expect(yield* Effect.promise(() => fs.readFile(path.join(source, "tracked.txt"), "utf8"))).toBe("unrelated\n")
      expect(yield* Effect.promise(() => fs.readFile(path.join(source, "untracked.txt"), "utf8"))).toBe("unrelated\n")
    }),
  )

  it.live("re-associates a session with another project without transferring changes", () =>
    Effect.gen(function* () {
      const sourceRoot = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      const destinationRoot = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      yield* Effect.promise(() => initRepo(sourceRoot.path))
      yield* Effect.promise(() => initRepo(destinationRoot.path))
      const source = abs(yield* Effect.promise(() => fs.realpath(sourceRoot.path)))
      const destination = abs(yield* Effect.promise(() => fs.realpath(destinationRoot.path)))
      // Identical root trees committed within one second can share one
      // Project ID. Make the destination a distinct local Git identity.
      yield* Effect.promise(() =>
        $`git remote add origin https://example.com/openfork-existing-move-destination.git`
          .cwd(destination)
          .quiet(),
      )
      const sourceProjectID = (yield* Project.Service.use((service) => service.resolve(source))).id
      const destinationProjectID = (yield* Project.Service.use((service) => service.resolve(destination))).id
      expect(sourceProjectID).not.toBe(destinationProjectID)

      const sessionID = SessionV2.ID.make("ses_move_cross_project")
      const { db } = yield* Database.Service
      yield* db
        .insert(ProjectTable)
        .values({ id: sourceProjectID, worktree: source, sandboxes: [], time_created: 1, time_updated: 1 })
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: sourceProjectID,
          slug: "move-cross-project",
          directory: source,
          title: "move cross project",
          version: "test",
          time_created: 1,
          time_updated: 1,
        })
        .run()
        .pipe(Effect.orDie)

      yield* Effect.promise(() => fs.writeFile(path.join(source, "tracked.txt"), "changed\n"))
      yield* MoveSession.Service.use((service) => service.moveSession({ sessionID, destination: { directory: destination } }))

      // Files stay where they were: no change transfer across projects.
      expect(yield* Effect.promise(() => fs.readFile(path.join(source, "tracked.txt"), "utf8"))).toBe("changed\n")
      expect(yield* Effect.promise(() => fs.readFile(path.join(destination, "tracked.txt"), "utf8"))).toBe(
        "initial\n",
      )
      expect(
        yield* db
          .select({ directory: SessionTable.directory, path: SessionTable.path, projectID: SessionTable.project_id })
          .from(SessionTable)
          .where(eq(SessionTable.id, sessionID))
          .get(),
      ).toEqual({ directory: destination, path: "", projectID: destinationProjectID })
      // The session resolves through the store with its new project association.
      expect((yield* SessionStore.Service.use((service) => service.get(sessionID)))?.projectID).toBe(
        destinationProjectID,
      )
    }),
  )

  it.live("moves direct children and grandchildren with a cross-project parent, not independently relocated sessions", () =>
    Effect.gen(function* () {
      const sourceRoot = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      const destinationRoot = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      yield* Effect.promise(() => initRepo(sourceRoot.path))
      yield* Effect.promise(() => initRepo(destinationRoot.path))
      const source = abs(yield* Effect.promise(() => fs.realpath(sourceRoot.path)))
      const destination = abs(yield* Effect.promise(() => fs.realpath(destinationRoot.path)))
      const elsewhere = abs(path.join(source, "elsewhere"))
      // Two repositories with identical initial trees and commit timestamps
      // can otherwise share a root commit and hence the same Project ID.
      // This is a local-only Git remote identity, with no network access.
      yield* Effect.promise(() =>
        $`git remote add origin https://example.com/openfork-move-destination.git`
          .cwd(destination)
          .quiet(),
      )
      yield* Effect.promise(() => fs.mkdir(elsewhere))
      const projectID = (yield* Project.Service.use((service) => service.resolve(source))).id
      const movedProject = (yield* Project.Service.use((service) => service.resolve(destination))).id
      expect(projectID).not.toBe(movedProject)
      const parentID = SessionV2.ID.make("ses_move_tree_parent")
      const childID = SessionV2.ID.make("ses_move_tree_child")
      const grandchildID = SessionV2.ID.make("ses_move_tree_grandchild")
      const otherDirID = SessionV2.ID.make("ses_move_tree_other_directory")
      const otherWorkspaceID = SessionV2.ID.make("ses_move_tree_other_workspace")
      const unrelatedID = SessionV2.ID.make("ses_move_tree_unrelated")
      const { db } = yield* Database.Service
      yield* db.insert(ProjectTable).values({
        id: projectID, worktree: source, sandboxes: [], time_created: 1, time_updated: 1,
      }).run().pipe(Effect.orDie)
      yield* db.insert(SessionTable).values([
        { id: parentID, project_id: projectID, slug: "parent", directory: source,
          title: "parent", version: "test", time_created: 1, time_updated: 1 },
        { id: childID, parent_id: parentID, project_id: projectID, slug: "child", directory: source,
          title: "child", version: "test", time_created: 1, time_updated: 1 },
        { id: grandchildID, parent_id: childID, project_id: projectID, slug: "grandchild", directory: source,
          title: "grandchild", version: "test", time_created: 1, time_updated: 1 },
        { id: otherDirID, parent_id: parentID, project_id: projectID, slug: "other-directory",
          directory: elsewhere, title: "other directory", version: "test", time_created: 1, time_updated: 1 },
        { id: otherWorkspaceID, parent_id: parentID, project_id: projectID, slug: "other-workspace",
          directory: source, workspace_id: WorkspaceV2.ID.make("wrk_unrelated"), title: "other workspace",
          version: "test", time_created: 1, time_updated: 1 },
        { id: unrelatedID, project_id: projectID, slug: "unrelated", directory: source,
          title: "unrelated", version: "test", time_created: 1, time_updated: 1 },
      ]).run().pipe(Effect.orDie)

      yield* MoveSession.Service.use((service) =>
        service.moveSession({ sessionID: parentID, destination: { directory: destination } }),
      )

      const rows = yield* db.select({
        id: SessionTable.id,
        directory: SessionTable.directory,
        projectID: SessionTable.project_id,
      }).from(SessionTable).all().pipe(Effect.orDie)
      const byID = new Map(rows.map((row) => [row.id, row]))
      for (const id of [parentID, childID, grandchildID]) {
        expect(byID.get(id)).toMatchObject({ id, directory: destination, projectID: movedProject })
      }
      expect(byID.get(otherDirID)).toMatchObject({ directory: elsewhere, projectID })
      expect(byID.get(otherWorkspaceID)).toMatchObject({ directory: source, projectID })
      expect(byID.get(unrelatedID)).toMatchObject({ directory: source, projectID })
    }),
  )

  it.live("rejects missing and non-directory targets before mutating the V1-backed session location", () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      yield* Effect.promise(() => initRepo(root.path))
      const source = abs(yield* Effect.promise(() => fs.realpath(root.path)))
      const file = abs(path.join(source, "tracked.txt"))
      const missing = abs(path.join(source, "does-not-exist"))
      const relative = abs("tracked.txt")
      const projectID = (yield* Project.Service.use((service) => service.resolve(source))).id
      const sessionID = SessionV2.ID.make("ses_move_invalid_target")
      const { db } = yield* Database.Service
      yield* db
        .insert(ProjectTable)
        .values({ id: projectID, worktree: source, sandboxes: [], time_created: 1, time_updated: 1 })
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID, project_id: projectID, slug: "invalid-target", directory: source,
          title: "invalid target", version: "test", time_created: 1, time_updated: 1,
        })
        .run()
        .pipe(Effect.orDie)

      for (const [directory, kind] of [
        [missing, "MoveSession.DestinationNotFoundError"],
        [file, "MoveSession.DestinationNotDirectoryError"],
        [relative, "MoveSession.DestinationInvalidPathError"],
      ] as const) {
        const failure = yield* MoveSession.Service.use((svc) =>
          svc.moveSession({ sessionID, destination: { directory } }),
        ).pipe(Effect.flip)
        expect(failure).toMatchObject({ _tag: kind })
        expect(yield* db.select({ directory: SessionTable.directory, projectID: SessionTable.project_id })
          .from(SessionTable).where(eq(SessionTable.id, sessionID)).get()).toEqual({ directory: source, projectID })
      }
    }),
  )

  it.live("rejects transferring changes across projects", () =>
    Effect.gen(function* () {
      const sourceRoot = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      const destinationRoot = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      yield* Effect.promise(() => initRepo(sourceRoot.path))
      yield* Effect.promise(() => initRepo(destinationRoot.path))
      const source = abs(yield* Effect.promise(() => fs.realpath(sourceRoot.path)))
      const destination = abs(yield* Effect.promise(() => fs.realpath(destinationRoot.path)))

      const sourceProjectID = (yield* Project.Service.use((service) => service.resolve(source))).id
      const sessionID = SessionV2.ID.make("ses_move_cross_project_changes")
      // Deterministic cross-project identity, without network access.
      yield* Effect.promise(() =>
        $`git remote add origin https://example.com/openfork-rejected-move-destination.git`
          .cwd(destination)
          .quiet(),
      )
      const { db } = yield* Database.Service
      yield* db
        .insert(ProjectTable)
        .values({ id: sourceProjectID, worktree: source, sandboxes: [], time_created: 1, time_updated: 1 })
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: sourceProjectID,
          slug: "move-cross-project-changes",
          directory: source,
          title: "move cross project changes",
          version: "test",
          time_created: 1,
          time_updated: 1,
        })
        .run()
        .pipe(Effect.orDie)

      const error = yield* MoveSession.Service.use((service) =>
        service.moveSession({ sessionID, destination: { directory: destination }, moveChanges: true }),
      ).pipe(Effect.flip)
      expect(error).toBeInstanceOf(MoveSession.DestinationProjectMismatchError)
      // The failed move leaves the session exactly where it was.
      expect(
        yield* db
          .select({ directory: SessionTable.directory, projectID: SessionTable.project_id })
          .from(SessionTable)
          .where(eq(SessionTable.id, sessionID))
          .get(),
      ).toEqual({ directory: source, projectID: sourceProjectID })
    }),
  )
})
