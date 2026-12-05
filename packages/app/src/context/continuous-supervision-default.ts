import type { ContinuousSupervisionSettings } from "./settings"

/** Enables feature availability in the UI without activating an auditor. */
export const continuousSupervisionEnabled = (value?: ContinuousSupervisionSettings) =>
  value?.enabled !== false
