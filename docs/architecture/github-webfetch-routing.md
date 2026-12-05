# OpenFork GitHub URL handling for web fetch

## Owner and behavior

`packages/opencode/src/tool/github-fetch-guidance.ts` owns the **pure URL classification**
used by the V1 `webfetch` tool and the `web({ action: "fetch" })` facade.
For recognized repository source/Gist URLs, this returns **non-fetching guidance**
with concrete, read-only `github` tool arguments. It does not silently run `gh`,
borrow credentials, waive `github` permissions, or present guidance as file content.
`forceWeb: true` explicitly bypasses this guidance and uses the normal
`webfetch` permission gate and public HTTP behavior.

Routing is exact-host and HTTPS-only; unknown domains and arbitrary/signed
queries remain ordinary HTTP. Do not introduce suffix-matching trust such as
`host.endsWith("githubusercontent.com")`.

| URL family                                                                                                                                                                                                | Behavior                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `raw.githubusercontent.com/OWNER/REPO/REF/PATH`                                                                                                                                                           | Read-only GitHub Contents API guidance; versioned and ordinary refs supported                                                                   |
| `raw.github.com/OWNER/REPO/REF/PATH`                                                                                                                                                                      | Legacy raw host; same repository content rules                                                                                                  |
| `github.com/OWNER/REPO/{blob,raw,tree}/REF/PATH`                                                                                                                                                          | Contents API guidance, including `?raw=1` / `?plain=1` only                                                                                     |
| `gist.githubusercontent.com/OWNER/ID/raw/[SHA/]FILENAME`                                                                                                                                                  | GitHub Gists API guidance; caller selects the file in the result's `files` map, checks `truncated`, and uses public raw HTTP for complete bytes |
| `gist.github.com/OWNER/ID`, `api.github.com/gists/ID[/SHA]`                                                                                                                                               | GitHub Gists API guidance                                                                                                                       |
| `api.github.com/repos/OWNER/REPO/...`                                                                                                                                                                     | Read-only API guidance                                                                                                                          |
| GitHub repository/issue/PR UI URLs                                                                                                                                                                        | Existing repository, issue, or PR guidance                                                                                                      |
| `avatars.githubusercontent.com`, `user-images.githubusercontent.com`, `camo.githubusercontent.com`, `media.githubusercontent.com`, `objects.githubusercontent.com`, archives, release assets, attachments | HTTP fetch; these are not safely convertible into a GitHub repository Contents API route                                                        |
| Binary source files (images, fonts, archives, media, executables, etc.)                                                                                                                                   | HTTP fetch, retaining HTTP body/MIME semantics; raw images can become image attachments                                                         |

For slash-bearing refs not provable from a raw/blob URL, **do not invent a
branch/path split**. Direct the model to the GitHub matching-refs heads/tags
API and only retrieve contents after resolving the ref. A version-shaped
single-segment ref is an explicit candidate, not proof; on 404, confirm the
ref/path split before claiming the file is missing.

## Entry-point boundaries

- Native `webfetch` and `web` facade: executable guidance and HTTP fallback,
  with real normal-session permission gating. See
  `packages/opencode/test/tool/webfetch.test.ts` and `web.test.ts`.
- OXP and OFXP external `web.fetch` adapters: independently authorized
  HTTP transport via `executeFetch`; they intentionally **do not** inherit a
  native Session's authenticated GitHub CLI or execute a native lazy `github`
  tool through a fabricated Session. This is a _different authentication and
  execution boundary_, not universal GitHub-tool parity.
- ACP, Code Mode, MCP, and other consumers: do not claim end-to-end GitHub
  redirection certification solely from native classifier tests. Verify their
  actual dispatcher and authority path before publishing parity claims.

## Regression evidence

From `packages/opencode`:
`bun test test/tool/webfetch.test.ts test/tool/web.test.ts`.
Also run `bun run typecheck`, the targeted formatter check, and
`git diff --check`. Verify both OpenWrt `openwrt-22.03` and
`openwrt-23.05` raw links, Gist raw/revision links, safe GitHub UI flags,
asset/CDN negatives, permission bypass only with explicit `forceWeb`,
and deceptive lookalike host rejection.
