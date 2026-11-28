import { Effect, Semaphore } from "effect"

// One process-wide budget for OXP's two independently exposed read fanouts.
// Individual direct reads are not wrapped here: batch leaves already hold a
// permit when they call the ordinary read service, so nested acquisition would
// deadlock when the global budget is full.
export const GLOBAL_CONCURRENCY = 6
const limiter = Semaphore.makeUnsafe(GLOBAL_CONCURRENCY)

export function withPermit<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return limiter.withPermit(effect)
}

export function readWindows<T, A, E, R>(
  items: ReadonlyArray<T>,
  execute: (item: T, index: number) => Effect.Effect<A, E, R>,
) {
  return Effect.forEach(items, (item, index) => withPermit(execute(item, index)), { concurrency: 3 })
}

export * as OxpReadFanout from "./read-fanout"
