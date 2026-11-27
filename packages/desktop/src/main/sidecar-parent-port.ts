import type { SidecarMessage } from "./sidecar-protocol"

export type SidecarParentPort = {
  readonly transport: "utility" | "node"
  postMessage(message: SidecarMessage): void
  on(event: "message", listener: (event: { data: unknown }) => void): void
  onDisconnect(listener: () => void): void
}

type UtilityPort = {
  postMessage(message: SidecarMessage): void
  on(event: "message", listener: (event: { data: unknown }) => void): unknown
}

type NodeChildPort = {
  connected?: boolean
  send(message: SidecarMessage, callback?: (error: Error | null) => void): unknown
  on(event: "message", listener: (message: unknown) => void): unknown
  on(event: "disconnect", listener: () => void): unknown
}

/** Normalize transport-specific IPC envelopes without changing protocol payloads. */
export function createSidecarParentPort(utility: UtilityPort | undefined, node: NodeChildPort | undefined): SidecarParentPort {
  if (utility) {
    return {
      transport: "utility",
      postMessage: (message) => utility.postMessage(message),
      on: (_event, listener) => { utility.on("message", listener) },
      onDisconnect: () => undefined,
    }
  }

  if (node && typeof node.send === "function") {
    return {
      transport: "node",
      postMessage: (message) => {
        // A false return is backpressure, not delivery failure. Never retry:
        // the message may already be queued.
        // Once the parent is gone, permit cleanup to finish without an
        // unhandled send error. The parent cannot receive a final response.
        if (node.connected === false) return
        node.send(message, (error) => {
          if (error) console.warn("Sidecar IPC send failed")
        })
      },
      on: (_event, listener) => { node.on("message", (data) => listener({ data })) },
      onDisconnect: (listener) => { node.on("disconnect", listener) },
    }
  }

  throw new Error("Sidecar parent IPC channel unavailable")
}

export function getSidecarParentPort(): SidecarParentPort {
  const node = typeof process.send === "function"
    ? {
        get connected() { return process.connected },
        send: process.send.bind(process),
        on(event: "message" | "disconnect", listener: ((message: unknown) => void) | (() => void)) {
          return process.on(event, listener as (...args: unknown[]) => void)
        },
      }
    : undefined
  return createSidecarParentPort(
    process.parentPort as UtilityPort | undefined,
    node,
  )
}
