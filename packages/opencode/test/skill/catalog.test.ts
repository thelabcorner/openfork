import { describe, expect } from "bun:test"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Effect, Layer } from "effect"
import { Skill } from "@/skill"
import { SkillCatalog } from "@/skill/catalog"
import { provideInstanceEffect, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import path from "path"
import fs from "fs/promises"

const it = testEffect(
  Layer.mergeAll(AppNodeBuilder.build(Skill.node), AppNodeBuilder.build(SkillCatalog.node), AppNodeBuilder.build(CrossSpawnSpawner.node)),
)

const writeSkill = async (root: string, relative: string, name: string, description: string) => {
  const dir = path.join(root, relative)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\n${name} body\n`)
}

describe("SkillCatalog", () => {
  it.instance(
    "matches execution discovery for local, config-dir, external, configured path and built-in skills",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const catalog = yield* SkillCatalog.Service.use((service) => service.list(test.directory))
        const execution = yield* Skill.Service.use((service) => service.all()).pipe(
          provideInstanceEffect(test.directory),
        )

        const summarize = (items: readonly { name: string; description?: string; location: string }[]) =>
          items
            .filter((item) => item.name !== "duplicate")
            .map((item) => ({ name: item.name, description: item.description, location: item.location }))
            .toSorted((a, b) => a.name.localeCompare(b.name))

        expect(summarize(catalog.skills)).toEqual(summarize(execution))
        // Duplicate-name winner selection is not a stable execution-owner
        // contract (Skill.Service loads matches concurrently). Our producer is
        // deterministic in discovery order: the later local match wins.
        expect(catalog.skills.filter((skill) => skill.name === "duplicate")).toEqual([
          expect.objectContaining({ description: "Local duplicate", location: path.join(test.directory, "skills", "duplicate", "SKILL.md") }),
        ])
        expect(execution.filter((skill) => skill.name === "duplicate")).toHaveLength(1)
        expect(catalog.skills.some((skill) => skill.name === "customize-opencode")).toBe(true)
        expect(catalog.remoteSkills).toBe("tier3")
      }),
    {
      git: true,
      config: { skills: { paths: ["custom-skills"] } },
      init: (root) =>
        Effect.promise(async () => {
          await writeSkill(root, "skills/local-skill", "local-skill", "Local skill")
          await writeSkill(root, ".opencode/skills/config-dir-skill", "config-dir-skill", "Config dir skill")
          await writeSkill(root, ".claude/skills/external-skill", "external-skill", "External skill")
          await writeSkill(root, "custom-skills/configured-skill", "configured-skill", "Configured skill")
          // Duplicate name: the later local discovery must override the earlier
          // external/config entries, exactly like Skill.Service.
          await writeSkill(root, "skills/duplicate", "duplicate", "Local duplicate")
          await writeSkill(root, ".claude/skills/duplicate", "duplicate", "External duplicate")
          // Invalid frontmatter is skipped by both owners.
          await fs.mkdir(path.join(root, "skills", "invalid"), { recursive: true })
          await fs.writeFile(path.join(root, "skills", "invalid", "SKILL.md"), "# no frontmatter\n")
        }),
    },
  )
})
