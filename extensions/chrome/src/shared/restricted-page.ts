/**
 * Chrome forbids extensions from inspecting or injecting into browser-internal
 * pages and into extension pages owned by another extension. Chrome reports the
 * latter as "Cannot access a chrome-extension:// URL of different extension".
 *
 * Detect those targets up front so browser tools return an actionable, typed
 * error instead of leaking a raw Chromium runtime.lastError string into the
 * model/tool transcript.
 */

const RESTRICTED_SCHEMES = [
  "chrome:",
  "chrome-extension:",
  "chrome-untrusted:",
  "chrome-search:",
  "devtools:",
  "edge:",
  "view-source:",
]

/**
 * User-safe, non-retryable explanation shared by the preflight guard and the
 * defensive error scrubber. Contains no raw URL, extension ID, or stack.
 */
export const RESTRICTED_PAGE_MESSAGE =
  "This browser tab is a browser internal or extension page that OpenFork cannot inspect or control. Open a normal web page (for example with browser_open) and retry."

/**
 * `about:blank` is a normal capturable document (the browser panel opens it as
 * an initial tab). Other about: URLs are privileged browser UI.
 */
export function isRestrictedTabUrl(url: string | undefined | null): boolean {
  if (typeof url !== "string" || url.length === 0) return false
  const lower = url.toLowerCase()
  if (lower === "about:blank") return false
  if (lower.startsWith("about:")) return true
  return RESTRICTED_SCHEMES.some((scheme) => lower.startsWith(scheme))
}

/**
 * Recognize Chromium's raw error text for a restricted/foreign-extension page.
 * Used only to SCRUB a leaked message into a typed error — never to decide
 * authorization on its own.
 */
export function isRestrictedPageError(message: string | undefined | null): boolean {
  if (typeof message !== "string") return false
  const lower = message.toLowerCase()
  if (lower.includes("chrome-extension:// url of different extension")) return true
  if (lower.includes("chrome-extension:// url of a different extension")) return true
  if (!lower.includes("cannot access")) return false
  return lower.includes("chrome-extension://") ||
    lower.includes("chrome://") ||
    lower.includes("restricted")
}
