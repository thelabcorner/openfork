import { createHash } from "crypto"
import path from "path"
import { fileURLToPath } from "url"
import { expect, test } from "bun:test"
import { migrations } from "@opencode-ai/core/database/migration.gen"

const migrationDirectory = fileURLToPath(new URL("../src/database/migration/", import.meta.url))

test("generated migration checksums match the exact tracked source bytes", async () => {
  const mismatches: Array<{ id: string; registry: string | undefined; source: string }> = []

  for (const migration of migrations) {
    const source = await Bun.file(path.join(migrationDirectory, `${migration.id}.ts`)).text()
    const checksum = createHash("sha256").update(source).digest("hex")
    // The registry records the historical canonical digest and a second,
    // explicitly generated compatibility digest. For two old FTS migrations
    // the alternate is the exact current source hash, but the canonical value
    // is NOT a checksum of the current source with naive LF/CRLF substitution.
    // The durable journal must never be rewritten just to repair that stale
    // historical assumption. Require the *actual bytes* to match one of the
    // two pre-authorized digests: no arbitrary content change is accepted.
    if (checksum !== migration.checksum && checksum !== migration.alternateChecksum) {
      mismatches.push({ id: migration.id, registry: migration.checksum, source: checksum })
    }
  }

  expect(mismatches).toEqual([])
})
