/**
 * Scalar-only InstanceStore lifetime counters. A sampler must be unregistered
 * when its owner scope closes; no project paths or instance contexts escape.
 */
type OwnerCounts = { cachedProjects: number; retainedWarmupFibers: number }
const samplers = new Set<() => OwnerCounts>()

export function registerInstanceStoreSampler(sample: () => OwnerCounts) {
  samplers.add(sample)
  return () => { samplers.delete(sample) }
}

export function instanceStoreResidencyStats(): OwnerCounts {
  let cachedProjects = 0
  let retainedWarmupFibers = 0
  for (const sample of samplers) {
    const counts = sample()
    cachedProjects += counts.cachedProjects
    retainedWarmupFibers += counts.retainedWarmupFibers
  }
  return { cachedProjects, retainedWarmupFibers }
}