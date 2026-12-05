import { Database as Sqlite } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

const child = path.join(import.meta.dir, "..", "fixtures", "oxp-swarm-readonly-project-child.ts")
const packageRoot = path.join(import.meta.dir, "..", "..")

test("file-backed OXP child uses one disposable DB: list still writes the global project row (RED)", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "openfork-oxp-readonly-parent-"))
  const databasePath = path.join(root, "oracle.db")
  try {
    const childProcess = Bun.spawn([process.execPath, child], {
      cwd: packageRoot,
      env: {
        ...process.env,
        OPENFORK_OXP_ORACLE_ROOT: root,
        OPENCODE_DB: databasePath,
        OPENCODE_DISABLE_CHANNEL_DB: "1",
        XDG_CONFIG_HOME: path.join(root, "config"),
        XDG_STATE_HOME: path.join(root, "state"),
        XDG_DATA_HOME: path.join(root, "data"),
        XDG_CACHE_HOME: path.join(root, "cache"),
        OPENCODE_TEST_HOME: path.join(root, "home"),
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(childProcess.stdout).text(),
      new Response(childProcess.stderr).text(),
      childProcess.exited,
    ])
    const encoded = stdout
      .split(/\r?\n/)
      .find((line) => line.startsWith('{"oxpOracle"'))
    if (exitCode !== 0 || !encoded) {
      throw new Error(`OXP readonly child failed (exit=${exitCode})\nstdout:\n${stdout}\nstderr:\n${stderr}`)
    }
    const report = JSON.parse(encoded).oxpOracle as {
      filename: string
      databasePath: string
      databaseList: { file?: string }
      auth: { tag: string; row: unknown; writes: { inserts: number; updates: number } }
      root: { tag: string; row: unknown; writes: { inserts: number; updates: number } }
      boot: { row: unknown; writes: { inserts: number; updates: number } }
      readOnly: { projectID: string; worktree: string; row: unknown; writes: { inserts: number; updates: number } }
      readOnlyGit: { projectID: string; worktree: string; row: unknown; writes: { inserts: number; updates: number } }
      readOnlyGitAlias: { projectID: string; worktree: string; row: unknown; writes: { inserts: number; updates: number } }
      readOnlyConcurrent: { row: unknown; writes: { inserts: number; updates: number } }
      list: { mutation?: unknown; row: unknown; writes: { inserts: number; updates: number } }
      warmList: { mutation?: unknown; row: unknown; writes: { inserts: number; updates: number } }
      selectFailure?: { tag: string; detail: string }
    }

    // The child sets OPENCODE_DB before importing AppRuntime. This must be the
    // exact disposable file the parent handed to it, not a process/global DB
    // inherited from the test runner or a user profile.
    expect(report.filename).toBe(databasePath)
    expect(report.databasePath).toBe(databasePath)
    expect(report.databaseList.file).toBe(databasePath)

    expect(report.auth.tag).toBe("OXP_AUTH_DENIED")
    expect(report.auth.row).toBeUndefined()
    expect(report.auth.writes).toEqual({ inserts: 0, updates: 0 })

    expect(report.root.tag).toBe("OXP_ROOT_NOT_FOUND")
    expect(report.root.row).toBeUndefined()
    expect(report.root.writes).toEqual({ inserts: 0, updates: 0 })

    // InstanceStore.provide alone reaches Project.fromDirectory and inserts the
    // global row. This is the hidden write that a source-only replacement at
    // swarm.ts:168 would leave in place.
    expect(report.boot.row).toMatchObject({ id: "global", worktree: "/" })
    expect(report.boot.writes).toEqual({ inserts: 1, updates: 0 })

    // Existing LoadInput.project/worktree already supports a read-only
    // InstanceStore entry: currentForDirectory resolves global "/" and
    // bootstrap.gate does not write the project row.
    expect(report.readOnly.projectID).toBe("global")
    expect(report.readOnly.worktree).toBe("/")
    expect(report.readOnly.row).toBeUndefined()
    expect(report.readOnly.writes).toEqual({ inserts: 0, updates: 0 })

    // A Git project takes the same pre-resolved read-only InstanceStore path
    // with its real worktree, not the global "/" sentinel.
    expect(report.readOnlyGit.projectID).not.toBe("global")
    expect(report.readOnlyGit.worktree).not.toBe("/")
    expect(report.readOnlyGit.row).toBeUndefined()
    expect(report.readOnlyGit.writes).toEqual({ inserts: 0, updates: 0 })

    // A Git junction resolves to the same project/worktree without a write.
    expect(report.readOnlyGitAlias.projectID).toBe(report.readOnlyGit.projectID)
    expect(report.readOnlyGitAlias.worktree).toBe(report.readOnlyGit.worktree)
    expect(report.readOnlyGitAlias.row).toBeUndefined()
    expect(report.readOnlyGitAlias.writes).toEqual({ inserts: 0, updates: 0 })

    // Six concurrent pre-resolved read-only entries still do not register a
    // global project row.
    expect(report.readOnlyConcurrent.writes).toEqual({ inserts: 0, updates: 0 })
    expect(report.readOnlyConcurrent.row).toBeUndefined()

    // The same file-backed DB proves the read action's actual writer count.
    // InstanceStore boot and swarm.ts both call Project.fromDirectory; the
    // first call inserts the global row and the second observes it.
    expect(report.list.writes.inserts).toBe(1)
    expect(report.list.writes.updates).toBe(0)
    expect(report.list.mutation).toBeUndefined()

    // With the InstanceStore entry warm, the explicit swarm.ts:168
    // Project.fromDirectory still inserts the global row.
    expect(report.warmList.row).toMatchObject({ id: "global", worktree: "/" })
    expect(report.warmList.writes).toEqual({ inserts: 1, updates: 0 })

    // A real read-side SQL failure maps to OXP_INVALID_ARGUMENT and retains
    // Drizzle's project/global SELECT detail. This is distinct from an absent
    // global row, which the project oracle proves succeeds.
    expect(report.selectFailure?.tag).toBe("OXP_INVALID_ARGUMENT")
    expect(report.selectFailure?.detail).toContain('from "project"')
    expect(report.selectFailure?.detail).toContain("params: global")

    // RED: a read-only OXP list must not create a durable global project.
    expect(report.list.row).toBeUndefined()
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 })
  }
}, 120_000)

test("parent-observed oracle file is not the user's default database", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "openfork-oxp-readonly-parent-"))
  const databasePath = path.join(root, "oracle.db")
  let observed: Sqlite | undefined
  try {
    const childProcess = Bun.spawn([process.execPath, child], {
      cwd: packageRoot,
      env: {
        ...process.env,
        OPENFORK_OXP_ORACLE_ROOT: root,
        OPENCODE_DB: databasePath,
        OPENCODE_DISABLE_CHANNEL_DB: "1",
        XDG_CONFIG_HOME: path.join(root, "config"),
        XDG_STATE_HOME: path.join(root, "state"),
        XDG_DATA_HOME: path.join(root, "data"),
        XDG_CACHE_HOME: path.join(root, "cache"),
        OPENCODE_TEST_HOME: path.join(root, "home"),
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(childProcess.stdout).text(),
      new Response(childProcess.stderr).text(),
      childProcess.exited,
    ])
    if (exitCode !== 0) throw new Error(`OXP readonly child failed (exit=${exitCode})\n${stderr}\n${stdout}`)
    observed = new Sqlite(databasePath, { readonly: true })
    observed.exec("PRAGMA busy_timeout = 250")
    const global = observed.query("SELECT id, worktree FROM project WHERE id = 'global'").get()
    const writes = observed.query("SELECT inserts, updates FROM oracle_project_writes").get()
    expect(global).toMatchObject({ id: "global", worktree: "/" })
    expect(writes).toEqual({ inserts: 1, updates: 0 })
  } finally {
    observed?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 })
  }
}, 120_000)
