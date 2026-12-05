import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8")

describe("Continuous Supervision composer layout wiring", () => {
  test("appears directly beside Goal Mode in the actual prompt toolbar", () => {
    const toolbar = read("../../../session-ui/src/v2/components/prompt-input/index.tsx")
    const goal = toolbar.indexOf("<Show when={props.goalControl}>")
    const supervision = toolbar.indexOf("<Show when={props.supervisionControl}>")
    const revision = toolbar.indexOf("<Show when={props.revisionControl}>")
    expect(goal).toBeGreaterThan(0)
    expect(supervision).toBeGreaterThan(goal)
    expect(revision).toBeGreaterThan(supervision)
    const entry = read("./prompt-input-v2.tsx")
    expect(entry).toContain("supervisionControl={")
    expect(entry).toContain("<SupervisionComposerControl sessionID={id} prompt={prompt} />")
  })

  test("does not reserve a separate supervision panel above the editor", () => {
    const dock = read("../pages/session/composer/session-composer-region.tsx")
    expect(dock).not.toContain("SupervisionComposerShelf")
    expect(dock).not.toContain("<SupervisionComposerControl")
    const control = read("./supervision-composer-control.tsx")
    expect(control).toContain('data-component="supervision-composer-control"')
    expect(control).not.toContain('data-component="supervision-composer-shelf"')
    expect(control).toContain('data-supervision-launcher=""')
    expect(control).toContain('"data-supervision-menu": ""')
    expect(control).toContain('triggerAs={IconButtonV2}')
    expect(control).toContain('aria-pressed={current()?.enabled === true}')
  })

  test("keeps recovery, consent, and reviewed-task controls inside on-demand popover", () => {
    const control = read("./supervision-composer-control.tsx")
    const open = control.indexOf("<Popover")
    const review = control.indexOf('data-supervision-review-toggle=""')
    expect(open).toBeGreaterThan(0)
    expect(review).toBeGreaterThan(open)
    for (const marker of [
      "onClick={() => void refreshNow()}",
      "onClick={() => void repair()}",
      "onClick={() => void toggle()}",
      "settings.general.setContinuousSupervision",
      "onChange={(event) => setShareAcrossRoutes(event.currentTarget.checked)}",
      "onClick={() => void queue()}",
      "onClick={() => void runQueued()}",
      'data-component="supervision-control-error"',
    ]) expect(control).toContain(marker)
  })
})
