/** A toast activation may navigate only to a local, validated OpenFork session. */
export function nativeNotificationTarget(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 4096) return
  try {
    const url = new URL(value)
    if (url.protocol !== "opencode:" || url.hostname !== "open-session") return
    if (url.username || url.password || url.port || (url.pathname && url.pathname !== "/") || url.hash) return
    const serverKey = url.searchParams.get("server")
    if (url.searchParams.size !== (serverKey ? 3 : 2) || !url.searchParams.has("directory") || !url.searchParams.has("session")) return
    if (serverKey && (serverKey.length > 256 || /[\x00-\x1f\x7f]/.test(serverKey))) return
    const directory = url.searchParams.get("directory")
    const sessionID = url.searchParams.get("session")
    if (!directory || !/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(directory)) return
    if (!sessionID || !/^ses_[A-Za-z0-9_-]{1,124}$/.test(sessionID)) return
    return url.href
  } catch {
    return
  }
}

function escapeXml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;")
}

/** Encodes a durable destination into Windows toast activation, not renderer memory. */
export function windowsNotificationToastXml(input: { title: string; body: string; deepLink: string }) {
  const deepLink = nativeNotificationTarget(input.deepLink)
  if (!deepLink) return
  return `<toast activationType="foreground" launch="${escapeXml(deepLink)}"><visual><binding template="ToastGeneric"><text>${escapeXml(input.title)}</text><text>${escapeXml(input.body)}</text></binding></visual></toast>`
}
