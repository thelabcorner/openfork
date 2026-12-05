export * as OfxpSessionSearch from "./session-search"

import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { OfxpPeer } from "@opencode-ai/core/ofxp-peer"
import { Ofxp } from "@opencode-ai/schema/ofxp"
import { ExchangeError } from "@/exchange/error"
import { ExchangeSessionSearch } from "@/exchange/session-search"
import { OfxpRoot } from "../root"

export interface Dependencies {
  readonly db: Database.Interface["db"]
  /** Production keeps FTS recall off the latency-sensitive read and writer lanes. */
  readonly scanDb?: Database.Interface["scanDb"]
  readonly withScanDb?: Database.Interface["withScanDb"]
  readonly peers: OfxpPeer.Interface
  readonly roots: OfxpRoot.Interface
}

export interface Input
  extends Omit<
    ExchangeSessionSearch.Input,
    "directoryPrefixes" | "repairIndex" | "scopeLabel"
  > {
  readonly rootID?: Ofxp.RootID
}

export interface Result
  extends Omit<ExchangeSessionSearch.Result, "metadata"> {
  readonly metadata: ExchangeSessionSearch.Metadata & {
    readonly grantRevision: number
    readonly authorizedRoots: number
  }
}

function cancelled(signal?: AbortSignal) {
  return signal?.aborted
    ? Effect.fail(
        new ExchangeError.Cancelled({
          detail: "OFXP Session search was cancelled",
        }),
      )
    : Effect.void
}

/**
 * OFXP supervision adapter for indexed Session recall.
 *
 * The capability dispatcher exposes this through `session.search`; the shared
 * Exchange query owns recall while this adapter owns peer grants, approved
 * roots, revocation checks, and safe directory projection.
 */
export const execute = Effect.fn("OfxpSessionSearch.execute")(function* (
  deps: Dependencies,
  peerID: Ofxp.PeerID,
  input: Input,
  signal?: AbortSignal,
) {
  yield* cancelled(signal)

  const access = yield* deps.peers.access(peerID)
  const grantRevision = access.info.grantRevision
  const publicRoots = input.rootID
    ? [{ id: input.rootID }]
    : (yield* deps.peers.roots(peerID))
        .filter((root) => root.available)
        .map((root) => ({ id: root.id }))

  if (publicRoots.length === 0) {
    return yield* new ExchangeError.AuthorityDenied({
      detail: "OFXP Session search has no approved roots",
    })
  }

  const admitted = yield* Effect.forEach(
    publicRoots,
    ({ id }) =>
      deps.peers
        .authorize({
          peerID,
          capability: "sessionSupervision",
          rootID: id,
          expectedGrantRevision: grantRevision,
        })
        .pipe(Effect.flatMap((authorization) => deps.roots.verify(authorization))),
    { concurrency: 8 },
  )

  // Nested approved roots are valid. Prefer the most-specific root for public
  // projection so the same native directory has one deterministic virtual form.
  const projectedRoots = [...admitted].sort(
    (left, right) => right.rootPath.length - left.rootPath.length,
  )

  yield* cancelled(signal)
  const runSearch = (db: Database.Interface["db"]) =>
    ExchangeSessionSearch.execute(
      db,
      {
        ...input,
        limit: Math.min(input.limit ?? 10, 10),
        directoryPrefixes: projectedRoots.map((root) => root.rootPath),
        scopeLabel: input.rootID ? "root:" + input.rootID : "approved-roots",
      },
      {
        budgetSurface: "ofxp",
        revalidate: () =>
          Effect.gen(function* () {
            yield* cancelled(signal)
            for (const root of admitted) {
              const authorization = yield* deps.peers.authorize({
                peerID,
                capability: "sessionSupervision",
                rootID: root.rootID,
                expectedGrantRevision: grantRevision,
              })
              yield* deps.roots.verify(authorization)
            }
          }),
        projectDirectory: (directory) => {
          const root = projectedRoots.find((candidate) => {
            try {
              OfxpRoot.toVirtualPath(candidate, directory)
              return true
            } catch {
              return false
            }
          })
          if (!root) {
            throw new ExchangeError.PathEscape({
              detail: "Session search result escaped every approved OFXP root",
            })
          }
          return OfxpRoot.toVirtualPath(root, directory)
        },
      },
    )
  const result = yield* (deps.withScanDb
    ? deps.withScanDb(runSearch)
    : deps.scanDb
      ? Effect.flatMap(deps.scanDb(), runSearch)
      : runSearch(deps.db))

  return {
    ...result,
    metadata: {
      ...result.metadata,
      grantRevision,
      authorizedRoots: admitted.length,
    },
  } satisfies Result
})
