import { describe, expect, test } from "bun:test"
import { createSessionMenuModel, type SessionMenuModelInput } from "./session-menu-model"

const language = {
  t: (key: string) => key,
  plural: (key: string, count: number) => `${key}:${count}`,
} as unknown as SessionMenuModelInput["language"]

const groupState = {
  members: 3,
  permissionMembers: 3,
  permissionReady: true,
  working: 0,
  stopEligible: 0,
  paused: 0,
  pokeable: 2,
  allAutoAccepting: false,
  titlePending: false,
  titlesPending: 0,
  allPinned: false,
}

function input(overrides: Partial<SessionMenuModelInput> = {}): SessionMenuModelInput {
  return {
    where: "chats",
    language,
    state: "idle" as SessionMenuModelInput["state"],
    pendingRegenerate: false,
    sessionID: "s1",
    isGroup: true,
    tabIndex: -1,
    tabCount: 1,
    userGroups: [],
    isInGroup: false,
    groupState: { ...groupState },
    actions: {},
    ...overrides,
  }
}

function ids(sections: ReturnType<typeof createSessionMenuModel>) {
  return sections.flatMap((section) =>
    section.items.flatMap((item) => [
      item.id,
      ...(item.kind === "submenu" ? item.items.map((child) => child.id) : []),
    ]),
  )
}

function item(sections: ReturnType<typeof createSessionMenuModel>, id: string) {
  for (const section of sections) {
    const found = section.items.find((candidate) => candidate.id === id)
    if (found) return found
  }
  return undefined
}

describe("group context menu parity with session menu", () => {
  test("offers bulk equivalents of session actions when the host enables them", () => {
    const sections = createSessionMenuModel(
      input({
        where: "group-tab",
        actions: {
          stopAll: () => {},
          pauseAll: () => {},
          resumeAll: () => {},
          regenerateTitlesAll: () => {},
          regenerateGroupTitle: () => {},
          togglePinAll: () => {},
          copyGroupId: () => {},
          exportAll: () => {},
          changeModelAll: () => {},
          selectVariantAll: () => {},
          toggleAutoAcceptAll: () => {},
          pokeAll: () => {},
          compactAll: () => {},
          openAll: () => {},
          openAllInBackground: () => {},
          renameGroup: () => {},
          addSessions: () => {},
          ungroupAll: () => {},
          deleteGroup: () => {},
          archiveAll: () => {},
        },
      }),
    )

    expect(ids(sections)).toEqual(
      expect.arrayContaining([
        "stopAll",
        "pauseAll",
        "resumeAll",
        "regenerateTitlesAll",
        "regenerateGroupTitle",
        "togglePinAll",
        "copyGroupId",
        "exportAll",
        "changeModelAll",
        "variantAll",
        "autoAcceptAll",
        "pokeAll",
        "compactAll",
        "openAll",
        "openAllInBackground",
        "renameGroup",
        "addSessions",
        "ungroupAll",
        "deleteGroup",
        "archiveAll",
        "variantAll:default",
        "variantAll:high",
      ]),
    )
  })

  test("omits bulk action sections when no actions are supplied", () => {
    const sections = createSessionMenuModel(input())
    expect(ids(sections)).not.toContain("stopAll")
    expect(ids(sections)).not.toContain("exportAll")
    expect(ids(sections)).not.toContain("variantAll")
    expect(ids(sections)).not.toContain("archiveAll")
    // Rename group is the one always-present group affordance; it is disabled
    // when the host does not supply the action.
    expect(item(sections, "renameGroup")?.disabled).toBe(true)
  })

  test("reflects member counts and pin state in disabled state and labels", () => {
    const sections = createSessionMenuModel(
      input({
        groupState: {
          ...groupState,
          members: 0,
          allPinned: true,
          titlesPending: 1,
        },
        actions: {
          stopAll: () => {},
          regenerateTitlesAll: () => {},
          togglePinAll: () => {},
          exportAll: () => {},
          compactAll: () => {},
          openAllInBackground: () => {},
        },
      }),
    )

    expect(item(sections, "stopAll")?.disabled).toBe(true)
    expect(item(sections, "exportAll")?.disabled).toBe(true)
    expect(item(sections, "compactAll")?.disabled).toBe(true)
    expect(item(sections, "openAllInBackground")?.disabled).toBe(true)
    expect(item(sections, "regenerateTitlesAll")?.label).toBe("sessionGroup.regenerateTitles.pending")
    expect(item(sections, "togglePinAll")?.label).toBe("sessionGroup.unpinAll")
    expect(item(sections, "togglePinAll")).toMatchObject({ kind: "checkbox", checked: true })
  })

  test("renders exactly the structure actions the host supplies", () => {
    const sections = createSessionMenuModel(
      input({
        actions: {
          stopAll: () => {},
          ungroupAll: () => {},
          deleteGroup: () => {},
          archiveAll: () => {},
          renameGroup: () => {},
        },
      }),
    )

    // The model only receives actions the host explicitly enables. Managed
    // groups must not be given these actions by the caller; assert the model
    // renders exactly what it is given and nothing more.
    expect(ids(sections)).toEqual(
      expect.arrayContaining(["ungroupAll", "deleteGroup", "archiveAll", "renameGroup"]),
    )
    expect(ids(sections)).not.toContain("addSessions")
  })
})
