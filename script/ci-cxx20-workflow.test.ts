import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const workflow = readFileSync(resolve(import.meta.dir, "../.github/workflows/ci.yml"), "utf8")
const release = readFileSync(resolve(import.meta.dir, "../.github/workflows/dev-pre-release.yml"), "utf8")

test("CI selects verified C++20 before running native install scripts", () => {
  const preflight = workflow.indexOf("- name: Select a C++20 compiler for native bindings")
  const install = workflow.indexOf("- name: Install workspace")
  expect(preflight).toBeGreaterThan(0)
  expect(install).toBeGreaterThan(preflight)
  const step = workflow.slice(preflight, install)
  expect(step).toContain("-std=gnu++20")
  expect(step).toContain("static_assert(std::integral<int>)")
  expect(step).toContain('probe="$RUNNER_TEMP/openfork-ci-cxx20-probe.cpp"')
  expect(step).toContain('"$1" -std=gnu++20 -fsyntax-only "$probe"')
  expect(step).not.toContain('"$1" -std=gnu++20 -x c++ -fsyntax-only -')
  expect(step).toContain("supports_cpp20")
  expect(step).toContain("clang++-17")
  expect(step).toContain("gnu++2a")
  expect(step).toContain("openfork-ci-draft-cxx20-probe.cpp")
  expect(step).toContain('g++ -std=gnu++2a -fsyntax-only "$draft_probe"')
  expect(step).toContain('"$compiler" -std=gnu++20 -fsyntax-only "$draft_probe"')
  expect(step).toContain("native addon compilation remains mandatory")
  expect(step).toContain("OPENFORK_NATIVE_CXX")
  expect(step).toContain("os.execv(driver, [driver, *args])")
  expect(step).toContain("supports_cpp20")
  expect(step).not.toContain("zig-x86_64-linux")
  expect(step).not.toContain("sudo apt-get")
  expect(step).toContain('echo "CC=$cc" >> "$GITHUB_ENV"')
  expect(step).toContain('echo "CXX=$compiler" >> "$GITHUB_ENV"')
  expect(workflow).toContain("run: bun install --frozen-lockfile")
})

test("CI remains on main pushes while integration push release is opt-in", () => {
  expect(workflow).toMatch(/push:\s*\n\s*branches: \[main\]/)
  expect(workflow).not.toContain("[skip release]")
  expect(release).toContain("github.event_name != 'push'")
  expect(release).toContain("'[skip release]'")
})
