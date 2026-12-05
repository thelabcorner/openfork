import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiError, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { described } from "./metadata"
import { Capacity } from "@/capacity/capacity"
import * as GeneralUsage from "@/capacity/general-usage"

const DirectoryQuery = Schema.Struct({
  directory: Schema.optional(Schema.String),
})

export const ForkCredentialInfo = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  active: Schema.Boolean,
  timeCreated: Schema.Finite,
})

export const ForkWindowUsage = Schema.Struct({
  label: Schema.Literals(["5h", "week", "month"]),
  spentUSD: Schema.Finite,
  limitUSD: Schema.Finite,
  // The official provider's own used-percentage for this window, preserved
  // verbatim from the merged official snapshot. Additive for old clients;
  // prefer it over `spentUSD / limitUSD`, whose denominator is a local dollar
  // budget rather than this window's own meter.
  officialPercent: Schema.optional(Schema.Finite),
  estimatedPercent: Schema.optional(Schema.Finite),
  resetsAt: Schema.Finite,
  clearsAt: Schema.Finite,
  lastUsedAt: Schema.optional(Schema.Finite),
  callsInWindow: Schema.Finite,
  source: Schema.optional(Schema.Literals(["api", "local"])),
  status: Schema.optional(Schema.String),
})

export const ForkCredentialUsage = Schema.Struct({
  credentialID: Schema.String,
  // Routing identity in the unified Zen account pool (`zen-<hash>`), shared by
  // env and vault keys. Clients key per-account spend off this field; the
  // vault UUID in `credentialID` remains the stable store key. Absent on old
  // servers; always treat as optional.
  accountID: Schema.optional(Schema.String),
  windows: Schema.Array(ForkWindowUsage),
  // Additive envelope metadata about the official snapshot served for this
  // credential (age/status of the remote OpenCode Go usage data). Absent for
  // old servers / local-only responses; clients must treat as optional.
  official: Schema.optional(
    Schema.Struct({
      fetchedAt: Schema.Finite,
      ageMs: Schema.Finite,
      status: Schema.Literals(["ok", "stale", "error"]),
    }),
  ),
})

export const ForkUsageResult = Schema.Struct({
  aggregate: Schema.Array(ForkWindowUsage),
  byCredential: Schema.Array(ForkCredentialUsage),
  // The shared pool default (env-first, else vault-designated). A separately
  // connected opencode-go provider credential can take precedence for bare Go
  // traffic; these fields describe the pool rather than every auth source.
  defaultAccountID: Schema.optional(Schema.String),
  defaultAccountLabel: Schema.optional(Schema.String),
  // Actual account identity used by a bare opencode-go request after applying
  // direct-provider-auth > shared-pool precedence. Additive for old clients.
  routedAccountID: Schema.optional(Schema.String),
  routedAccountLabel: Schema.optional(Schema.String),
  routedAccountSource: Schema.optional(Schema.Literals(["provider", "pool"])),
})

const root = "/fork/credential"

export const ForkCredentialApi = HttpApi.make("fork-credential").add(
  HttpApiGroup.make("fork-credential")
    .add(
      HttpApiEndpoint.get("list", root, {
        success: described(Schema.Array(ForkCredentialInfo), "Stored OpenCode Zen credentials"),
      }).annotateMerge(
        OpenApi.annotations({ identifier: "fork.credential.list", summary: "List OpenCode Zen credentials" }),
      ),
    )
    .add(
      HttpApiEndpoint.post("add", root, {
        query: DirectoryQuery,
        payload: Schema.Struct({ key: Schema.String, label: Schema.optional(Schema.String) }),
        success: described(ForkCredentialInfo, "Added credential"),
        error: HttpApiError.BadRequest,
      }).annotateMerge(OpenApi.annotations({ identifier: "fork.credential.add", summary: "Add an OpenCode Zen key" })),
    )
    .add(
      HttpApiEndpoint.post("setDefault", `${root}/:id/default`, {
        params: { id: Schema.String },
        query: DirectoryQuery,
        success: described(Schema.Boolean, "Credential designated as default"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "fork.credential.setDefault",
          summary: "Designate the default (routing) credential",
        }),
      ),
    )
    .add(
      HttpApiEndpoint.patch("rename", `${root}/:id`, {
        params: { id: Schema.String },
        payload: Schema.Struct({ label: Schema.String }),
        success: described(Schema.Boolean, "Renamed credential"),
      }).annotateMerge(OpenApi.annotations({ identifier: "fork.credential.rename", summary: "Rename a credential" })),
    )
    .add(
      HttpApiEndpoint.delete("remove", `${root}/:id`, {
        params: { id: Schema.String },
        query: DirectoryQuery,
        success: described(Schema.Boolean, "Removed credential"),
      }).annotateMerge(OpenApi.annotations({ identifier: "fork.credential.remove", summary: "Remove a credential" })),
    )
    .add(
      HttpApiEndpoint.get("usage", "/fork/usage", {
        success: described(ForkUsageResult, "Aggregate and per-credential OpenCode Go usage"),
      }).annotateMerge(OpenApi.annotations({ identifier: "fork.usage.get", summary: "Get OpenCode Go usage" })),
    )
    .add(
      HttpApiEndpoint.get("goPlans", "/fork/go-plan", {
        success: Schema.Array(Schema.Struct({
          accountID: Schema.String,
          plan: Schema.Literals(["go", "go-plus", "go-teams"]),
        })),
      }).annotateMerge(OpenApi.annotations({ identifier: "fork.goPlan.list", summary: "List local Go plan overrides" })),
    )
    .add(
      HttpApiEndpoint.patch("setGoPlan", "/fork/go-plan", {
        payload: Schema.Struct({
          accountID: Schema.String,
          plan: Schema.NullOr(Schema.Literals(["go", "go-plus", "go-teams"])),
        }),
        success: Schema.Boolean,
        error: HttpApiError.BadRequest,
      }).annotateMerge(OpenApi.annotations({ identifier: "fork.goPlan.set", summary: "Set or clear a local Go plan override" })),
    )
    .add(
      HttpApiEndpoint.get("generalUsage", "/fork/general-usage", {
        success: described(GeneralUsage.Snapshot, "Generalized workload projection"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "fork.generalUsage.get",
          summary: "Get generalized model usage",
          description:
            "Returns the local process-global workload projection used to estimate target-model cost/yield. This endpoint performs no provider quota I/O and never fabricates requests-left.",
        }),
      ),
    )
    .add(
      HttpApiEndpoint.get("capacity", "/fork/capacity", {
        success: described(Capacity.Snapshot, "Cross-provider personalized request-capacity projection"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "fork.capacity.get",
          summary: "Get provider request capacity",
          description:
            "Projects request capacity for every configured provider using machine-readable provider resources, published/request-rate priors where available, and durable personal workload statistics. OpenCode Go retains its calibrated hierarchical projection.",
        }),
      ),
    )
    .annotateMerge(OpenApi.annotations({ title: "fork-credential", description: "Fork-owned OpenCode Zen credential store." })),
)
