/**
 * Agent Experience (AX): steer GitHub RAG reads onto the authenticated gh
 * tool before anonymous HTTP egress. This is guidance, never a permission grant
 * or an implicit second tool invocation.
 */
type Route = {
  kind: "file" | "directory" | "issue" | "pull" | "repository" | "api" | "gist"
  example: string
  note?: string
}
const OWNER = /^[A-Za-z0-9-]+$/
const REPO = /^[A-Za-z0-9_.-]+$/
const GIST_ID = /^[0-9a-f]{8,64}$/i
const GIST_REVISION = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
const SIMPLE_REF = /^(?:main|master|[0-9a-f]{40})$/i
// Recognize versioned release refs on GitHub raw-content URLs without guessing
// arbitrary slash-bearing branch names (e.g. feature/big-change).
const VERSIONED_REF = /^(?:[A-Za-z0-9][A-Za-z0-9._-]*[-_])?v?\d+(?:\.\d+){1,3}(?:[-_][A-Za-z0-9._-]+)?$/i
// Binary content needs the original HTTP representation (images become tool
// attachments). The contents API and Gist JSON API aren't byte-for-byte fetches.
const BINARY_FILE =
  /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|tiff?|pdf|zip|tar|gz|tgz|bz2|xz|zst|7z|rar|woff2?|ttf|otf|mp[34]|m4a|wav|flac|ogg|webm|mov|avi|wasm|exe|dll|dylib|so|bin|jar|apk|ipa|sqlite|db|docx?|xlsx?|pptx?)$/i

function safeParts(pathname: string): string[] | undefined {
  const raw = pathname.split("/").slice(1)
  if (raw.at(-1) === "") raw.pop() // An ordinary trailing slash is not a path component.
  if (raw.some((segment) => !segment || /%(?:2f|5c|00|0a|0d)/i.test(segment))) return
  try {
    const parts = raw.map(decodeURIComponent)
    if (parts.some((part) => part === "." || part === ".." || /[\\/\r\n\0]/.test(part))) return
    return parts
  } catch {
    return
  }
}

const show = (value: unknown) => JSON.stringify(value)
function example(input: Record<string, unknown>) {
  return `github(${show(input)})`
}

function gistRoute(id: string, revision?: string, file?: string): Route {
  const endpoint = `gists/${id}${revision ? `/${revision}` : ""}`
  return {
    kind: "gist",
    example: example({ action: "api", endpoint }),
    note: `The GitHub Gists API returns a files map, not a single raw file. ${file ? `Select the exact file ${show(file)} from the response's files map. ` : "Select the requested file from the response's files map. "}Check its truncated flag; for full bytes, files absent from the returned map, or a byte-for-byte result, fetch the selected file's raw_url (or the original raw Gist URL) over ordinary public HTTP. GitHub authentication and raw HTTP permissions are separate.`,
  }
}

function contentRoute(owner: string, repo: string, op: string, rest: string[]): Route | undefined {
  // GitHub's Copy raw link UI can include explicit refs/heads/ or refs/tags/.
  // Those are ref namespaces, not source file path components.
  const scoped = rest[0] === "refs" && (rest[1] === "heads" || rest[1] === "tags") ? rest.slice(2) : rest
  const [ref, ...path] = scoped
  if (!ref || !path.length) return
  if (op !== "tree" && BINARY_FILE.test(path.at(-1)!)) return
  // Raw and blob URLs cannot reliably distinguish slash-containing refs
  // from source paths. Suggest discovery rather than inventing a ref boundary.
  if (!SIMPLE_REF.test(ref) && !VERSIONED_REF.test(ref)) {
    return {
      kind: op === "tree" ? "directory" : "file",
      example: example({
        action: "api",
        repo: `${owner}/${repo}`,
        endpoint: `repos/${owner}/${repo}/git/matching-refs/heads/${encodeURIComponent(ref)}`,
      }),
      note: `Resolve the ref/path boundary: the URL may contain a slash-bearing branch or tag, so this call discovers candidate branch refs rather than fetching content. Also check ${example({ action: "api", repo: `${owner}/${repo}`, endpoint: `repos/${owner}/${repo}/git/matching-refs/tags/${encodeURIComponent(ref)}` })} for tags. Match a returned ref to the source URL's segments and use its remaining pathname with the GitHub contents API and raw Accept header. Do not assume the first segment is the ref or claim content was fetched.`,
    }
  }
  const endpoint = `repos/${owner}/${repo}/contents/${path.map(encodeURIComponent).join("/")}`
  return {
    kind: op === "tree" ? "directory" : "file",
    example: example({
      action: "api",
      repo: `${owner}/${repo}`,
      endpoint,
      params: { ref },
      ...(op === "tree" ? {} : { headers: { Accept: "application/vnd.github.raw+json" } }),
    }),
    ...(VERSIONED_REF.test(ref)
      ? {
          note: "This version-shaped ref is a candidate single-segment branch/tag. If GitHub reports 404, verify the branch/tag and ref/path split (a slash-bearing ref may share the same prefix) before concluding the file is absent.",
        }
      : {}),
  }
}

/**
 * Exact-host GitHub source and Gist recognition. Other GitHubusercontent hosts
 * (objects, avatars, user-images, media, camo, release assets, attachments)
 * are ordinary HTTP/CDN resources, not Github API repository content.
 */
export function classifyGitHubFetch(url: string, format: "text" | "markdown" | "html"): Route | undefined {
  if (format === "html") return
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) return
  const host = parsed.hostname.toLowerCase()
  // GitHub's UI often appends ?raw=1 or ?plain=1 to blob URLs. Only accept
  // these exact harmless presentation flags on github.com. Signed URLs,
  // arbitrary query strings, and all query parameters on CDNs stay HTTP.
  if (parsed.search) {
    if (host !== "github.com" && host !== "www.github.com") return
    if (parsed.searchParams.size !== 1) return
    const [[key, value]] = parsed.searchParams
    if (!((key === "raw" || key === "plain") && value === "1")) return
  }
  const parts = safeParts(parsed.pathname)
  if (!parts) return
  if (host === "raw.githubusercontent.com" || host === "raw.github.com") {
    const [owner, repo, ...rest] = parts
    if (!owner || !repo || !OWNER.test(owner) || !REPO.test(repo)) return
    return contentRoute(owner, repo, "raw", rest)
  }
  if (host === "gist.githubusercontent.com") {
    const [owner, id, operation, ...rest] = parts
    if (!owner || !OWNER.test(owner) || !id || !GIST_ID.test(id) || operation !== "raw") return
    if (rest.length && BINARY_FILE.test(rest.at(-1)!)) return
    const revision = rest[0] && GIST_REVISION.test(rest[0]) ? rest[0] : undefined
    const filename = (revision ? rest.slice(1) : rest).join("/") || undefined
    return gistRoute(id, revision, filename)
  }
  if (host === "gist.github.com") {
    const id = parts.length === 1 ? parts[0] : parts.length === 2 && OWNER.test(parts[0]!) ? parts[1] : undefined
    if (!id || !GIST_ID.test(id)) return
    return gistRoute(id)
  }
  if (host === "api.github.com") {
    if (
      parts[0] === "gists" &&
      (parts.length === 2 || parts.length === 3) &&
      GIST_ID.test(parts[1]!) &&
      (parts.length === 2 || GIST_REVISION.test(parts[2]!))
    ) {
      return gistRoute(parts[1]!, parts[2])
    }
    const [namespace, owner, repo, ...rest] = parts
    if (namespace !== "repos" || !owner || !repo || !OWNER.test(owner) || !REPO.test(repo) || !rest.length) return
    return {
      kind: "api",
      example: example({ action: "api", repo: `${owner}/${repo}`, endpoint: parts.map(encodeURIComponent).join("/") }),
    }
  }
  if (host !== "github.com" && host !== "www.github.com") return
  const [owner, repo, op, ...rest] = parts
  if (!owner || !repo || !OWNER.test(owner) || !REPO.test(repo)) return
  if (op === "blob" || op === "raw" || op === "tree") return contentRoute(owner, repo, op, rest)
  if ((op === "pull" || op === "issues") && rest.length === 1) {
    const match = /^([1-9]\d*)(?:\.(diff|patch))?$/.exec(rest[0]!)
    if (!match) return
    const number = match[1]!
    if (op === "issues") {
      if (match[2]) return
      return {
        kind: "issue",
        example: example({
          action: "command",
          repo: `${owner}/${repo}`,
          argv: ["issue", "view", number, "--json", "title,body,state"],
        }),
      }
    }
    return {
      kind: "pull",
      example: example({
        action: "command",
        repo: `${owner}/${repo}`,
        argv: match[2] ? ["pr", "diff", number] : ["pr", "view", number, "--json", "title,body,state"],
      }),
    }
  }
  if (!op && rest.length === 0) {
    return {
      kind: "repository",
      example: example({
        action: "command",
        argv: ["repo", "view", `${owner}/${repo}`, "--json", "name,description,defaultBranchRef"],
      }),
    }
  }
}

/**
 * Successful, non-fetching result. Callers can explicitly opt out when gh is
 * inaccessible or exact public HTTP behavior is needed; no auth is borrowed.
 */
export function githubFetchGuidance(url: string, format: "text" | "markdown" | "html") {
  const route = classifyGitHubFetch(url, format)
  if (!route) return
  return {
    title:
      route.kind === "gist"
        ? "AX guidance: use GitHub for Gist content"
        : "AX guidance: use GitHub for repository research",
    output: [
      "AX routing guidance (not an error): no HTTP request was made, and no GitHub content was retrieved.",
      route.kind === "gist"
        ? "This looks like GitHub Gist content. Prefer the github tool (gh CLI, user account/permission scope) for Gist metadata and per-file text before anonymous HTTP egress."
        : "This looks like GitHub repository research. Prefer the authenticated github tool (gh CLI, user account/permission scope), rather than anonymous web fetch, particularly for private repositories and rate limits.",
      'First activate github via tool({action:"describe",tool:"github"}) unless a current descriptor has already been supplied through @github.',
      `Recommended github arguments: ${route.example}`,
      ...(route.note ? [route.note] : []),
      'Execute that operation using tool({action:"call",tool:"github",contract:<exact returned contract>,args:<recommended github argument object>}); do not substitute guessed contracts.',
      'If gh auth is unavailable, GitHub reports 403/rate-limit exhaustion, or exact HTTP representation is needed, use web({action:"fetch",forceWeb:true,...}) or webfetch({forceWeb:true,...}) for PUBLIC URLs. Avoid repeatedly retrying an exhausted GitHub API quota. Anonymous WebFetch does not grant access to private repository files; do not claim success without source content.',
    ].join("\n"),
    metadata: {
      advisory: "github-preferred",
      contentFetched: false,
      recommendedTool: "github",
      kind: route.kind,
    },
  }
}
