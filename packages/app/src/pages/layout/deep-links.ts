export const deepLinkEvent = "opencode:deep-link"

const parseUrl = (input: string) => {
  if (!input.startsWith("opencode://")) return
  if (typeof URL.canParse === "function" && !URL.canParse(input)) return
  try {
    return new URL(input)
  } catch {
    return
  }
}

export const parseDeepLink = (input: string) => {
  const url = parseUrl(input)
  if (!url) return
  if (url.hostname !== "open-project") return
  const directory = url.searchParams.get("directory")
  if (!directory) return
  return directory
}

export const parseNewSessionDeepLink = (input: string) => {
  const url = parseUrl(input)
  if (!url) return
  if (url.hostname !== "new-session") return
  const directory = url.searchParams.get("directory")
  if (!directory) return
  const prompt = url.searchParams.get("prompt") || undefined
  if (!prompt) return { directory }
  return { directory, prompt }
}

export const collectOpenProjectDeepLinks = (urls: string[]) =>
  urls.map(parseDeepLink).filter((directory): directory is string => !!directory)

export const collectNewSessionDeepLinks = (urls: string[]) =>
  urls.map(parseNewSessionDeepLink).filter((link): link is { directory: string; prompt?: string } => !!link)

/** Native notification target: a session, not a shell command or arbitrary browser URL. */
export function createOpenSessionDeepLink(directory: string, sessionID: string, serverKey?: string) {
  const url = new URL("opencode://open-session")
  url.searchParams.set("directory", directory)
  url.searchParams.set("session", sessionID)
  if (serverKey) url.searchParams.set("server", serverKey)
  return url.href
}

export function parseOpenSessionDeepLink(input: string) {
  const url = parseUrl(input)
  if (!url || url.hostname !== "open-session") return
  const directory = url.searchParams.get("directory")
  const sessionID = url.searchParams.get("session")
  if (!directory || !/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(directory)) return
  if (!sessionID || !/^ses_[A-Za-z0-9_-]{1,124}$/.test(sessionID)) return
  const serverKey = url.searchParams.get("server")
  if (url.searchParams.size !== (serverKey ? 3 : 2)) return
  if (serverKey && (serverKey.length > 256 || /[\x00-\x1f\x7f]/.test(serverKey))) return
  return serverKey ? { directory, sessionID, serverKey } : { directory, sessionID }
}

export const collectOpenSessionDeepLinks = (urls: string[]) =>
  urls.map(parseOpenSessionDeepLink).filter((link): link is { directory: string; sessionID: string; serverKey?: string } => !!link)

type OpenCodeWindow = Window & {
  __OPENCODE__?: {
    deepLinks?: string[]
  }
}

export const drainPendingDeepLinks = (target: OpenCodeWindow) => {
  const pending = target.__OPENCODE__?.deepLinks ?? []
  if (pending.length === 0) return []
  if (target.__OPENCODE__) target.__OPENCODE__.deepLinks = []
  return pending
}
