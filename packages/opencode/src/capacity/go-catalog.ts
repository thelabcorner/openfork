// Server entrypoint for the shared, browser-safe OpenCode Go economics
// contract. The decoder and evaluator live in @opencode-ai/schema so the
// renderer and Capacity cannot drift; this module only re-exports it for
// existing backend imports.
export * from "@opencode-ai/schema/model-select/go-catalog"
