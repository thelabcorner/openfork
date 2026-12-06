import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const root = resolve(import.meta.dir, "..")
const editor = readFileSync(resolve(root, "packages/session-ui/src/v2/components/prompt-input/index.tsx"), "utf8")
const lint = readFileSync(resolve(root, ".oxlintrc.json"), "utf8")

test("editor CSS zero-width placeholder keeps the original runtime class after JSX escaping", () => {
  const before = String.raw`const x = <div class="empty:before:content-['\200B']" />`
  const after = String.raw`const x = <div class={"empty:before:content-['\\200B']"} />`
  const compiler = new Bun.Transpiler({ loader: "tsx", target: "browser", jsxFactory: "h" })
  expect(compiler.transformSync(after)).toBe(compiler.transformSync(before))
  expect(editor).toContain(String.raw`empty:before:content-['\\200B']`)
})

test("raw incident evidence is preserved but excluded from code lint parser", () => {
  expect(lint).toContain("docs/plans/startup-investigation/raw/backend-link-predev-steps.ts")
})
