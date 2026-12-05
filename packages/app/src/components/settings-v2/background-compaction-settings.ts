/** The runtime configuration is authoritative; this is not a renderer-local preference. */
export type BackgroundCompactionConfig = {
  compaction?: { auto?: boolean }
  experimental?: { background_compaction?: boolean }
}

export function backgroundCompactionState(config: BackgroundCompactionConfig) {
  const enabled = config.experimental?.background_compaction === true
  const available = config.compaction?.auto !== false
  return {
    enabled,
    available,
    // When auto-compaction is disabled, still let users turn off a saved flag.
    canToggle: available || enabled,
  }
}

/** The server deep-merges this narrow global-config patch with unrelated settings. */
export function backgroundCompactionPatch(enabled: boolean) {
  return { experimental: { background_compaction: enabled } } as const
}

export function autoCompactionPatch(enabled: boolean) {
  return { compaction: { auto: enabled } } as const
}