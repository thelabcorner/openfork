/**
 * Public ACP host protocol surface for foreign Electron hosts.
 *
 * This subpath owns protocol framing, connection fencing, negotiation and
 * bounded normalization only. It deliberately does not own child spawning,
 * runtime lifecycle, filesystem/artifact authority, or renderer projection.
 */
export * from "./codec.ts"
export * from "./connection.ts"
export * from "./normalize.ts"
