export * as ConfigExperimental from "./experimental"

import { Schema } from "effect"
import { Catalog } from "../catalog"
import { Policy as PolicyV2 } from "../policy"

// Each core domain exports the policy actions it supports. Adding an action to
// this union makes it valid in authored config while keeping Policy generic.
export const PolicyAction = Schema.Union([Catalog.PolicyActions])

export class Policy extends Schema.Class<Policy>("ConfigV2.Experimental.Policy")({
  ...PolicyV2.Info.fields,
  action: PolicyAction,
}) {}

export class Experimental extends Schema.Class<Experimental>("ConfigV2.Experimental")({
  disable_paste_summary: Schema.optional(Schema.Boolean),
  batch_tool: Schema.optional(Schema.Boolean),
  openTelemetry: Schema.optional(Schema.Boolean),
  primary_tools: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  continue_loop_on_deny: Schema.optional(Schema.Boolean),
  mcp_timeout: Schema.optional(Schema.Number),
  policies: Policy.pipe(Schema.Array, Schema.optional),
  // Destructive repetition-loop recovery. Intentionally opt-in while the
  // detector is being calibrated against real agent/conversational traffic.
  spad_recovery: Schema.optional(Schema.Boolean),
  spad_observe_only: Schema.optional(Schema.Boolean),
  // Cheap special-agent review of ambiguous SPAD observations. Enabled by
  // default unless explicitly false. The auditor is calibration/veto-only and
  // has no destructive authority.
  spad_auditor: Schema.optional(Schema.Boolean),
  spad_auditor_model: Schema.optional(Schema.String),
  // Continuous supervision is available by default. Per-session activation
  // and any completion/correction action still require separate operator
  // consent. An explicit false remains an administrative kill switch.
  continuous_supervision: Schema.optional(Schema.Boolean),
  continuous_supervision_model: Schema.optional(Schema.String),
}) {}

/** Feature availability, not authorization for any session or model call. */
export const continuousSupervisionAvailable = (
  experimental?: { readonly continuous_supervision?: boolean },
) => experimental?.continuous_supervision !== false
