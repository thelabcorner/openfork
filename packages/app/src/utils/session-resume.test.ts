import { describe, expect, test } from "bun:test"
import { resumeSession } from "./session-resume"

describe("Session Resume request ownership", () => {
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
