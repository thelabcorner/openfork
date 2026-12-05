import { describe, expect, test } from "bun:test"
import { resumeSession, explainResumeError } from "./session-resume"

describe("Session Resume request ownership", () => {
  test("converts typed recovery conflicts into an actionable pause-safe message", async () => {
    const response = {
      data: {
        error: {
          code: "SESSION_RECOVERY_UNCONTAINED",
          message: "Session recovery cannot prove the interrupted generation safe",
        },
      },
    }
    const error = explainResumeError(response)
    expect(error.message).toContain("No work resumed")
    expect(error.message).toContain("cannot be proven safe")
    expect(error.cause).toBe(response)
    const api = { resume: async () => { throw response } }
    await expect(resumeSession(api, "ses_fenced")).rejects.toThrow("No work resumed")
  })

  test("distinguishes ownership races from unresolved transcript evidence", () => {
    expect(explainResumeError({ code: "SESSION_RECOVERY_RACE" }).message)
      .toContain("ownership changed")
    expect(explainResumeError({ error: { code: "SESSION_RECOVERY_OWNED_ELSEWHERE" } }).message)
      .toContain("Another OpenFork runtime")
    const unknown = new Error("permission denied")
    expect(explainResumeError(unknown)).toBe(unknown)
  })

  test("same API and Session coalesce concurrent clicks but not subsequent explicit resumes", async () => {
    let calls = 0
    let release!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const api = {
      resume: async ({ sessionID }: { sessionID: string }) => {
        expect(sessionID).toBe("ses_a")
        calls++
        await blocked
      },
    }
    const first = resumeSession(api, "ses_a")
    const duplicate = resumeSession(api, "ses_a")
    expect(duplicate).toBe(first)
    release()
    await Promise.all([first, duplicate])
    expect(calls).toBe(1)
    await resumeSession(api, "ses_a")
    expect(calls).toBe(2)
  })

  test("different server API objects never share resume ownership", async () => {
    let calls = 0
    const apiA = {
      resume: async () => {
        calls++
      },
    }
    const apiB = {
      resume: async () => {
        calls++
      },
    }
    await Promise.all([resumeSession(apiA, "ses_a"), resumeSession(apiB, "ses_a")])
    expect(calls).toBe(2)
  })

  test("errors and explicit negative acknowledgments are surfaced and allow a fresh retry", async () => {
    let calls = 0
    const api = {
      resume: async (): Promise<unknown> => {
        calls++
        if (calls === 1) throw new Error("interrupted execution is fenced")
        if (calls === 2) return { data: false }
        return undefined
      },
    }
    await expect(resumeSession(api, "ses_a")).rejects.toThrow("interrupted execution is fenced")
    await expect(resumeSession(api, "ses_a")).rejects.toThrow("not acknowledged")
    await expect(resumeSession(api, "ses_a")).resolves.toBeUndefined()
    expect(calls).toBe(3)
  })
})
