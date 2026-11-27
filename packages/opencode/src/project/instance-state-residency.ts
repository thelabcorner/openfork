/**
 * Scalar-only residency counters for per-directory InstanceState ScopedCaches.
 *
 * A sampler must be unregistered when its owner scope closes. No directory
 * strings, service values, InstanceContexts or callbacks escape this module;
 * consumers only ever see aggregate integers.
 */
export interface InstanceStateResidencyStats {
  readonly activeCaches: number
  readonly residentDirectoryValues: number
}

type Sampler = () => InstanceStateResidencyStats

const samplers = new Set<Sampler>()

export function registerInstanceStateSampler(sample: Sampler) {
  samplers.add(sample)
  return () => {
    samplers.delete(sample)
  }
}

export function instanceStateResidencyStats(): InstanceStateResidencyStats {
  let activeCaches = 0
  let residentDirectoryValues = 0
  for (const sample of samplers) {
    const counts = sample()
    activeCaches += counts.activeCaches
    residentDirectoryValues += counts.residentDirectoryValues
  }
  return { activeCaches, residentDirectoryValues }
}
