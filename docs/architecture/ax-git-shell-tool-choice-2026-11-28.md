# AX: native Git and GitHub tool choice

## Problem and precedent

The shell prompt previously recommended raw git and gh for repository tasks,
despite the default typed git tool and lazy authenticated github tool. This
conflicted with the agent-experience skill's preference for discoverable,
purpose-built operations and explicit recovery. The existing
github-fetch-guidance.ts / forceWeb behavior is the precedent: return an
actionable, truthful advisory without doing the wrong-path operation.
Web search itself is not equivalent to a GitHub repository lookup.

## Contract

The native shell prompt recommends git for local operations and gives the
exact describe/call workflow for github. The shell leaf uses a bounded
literal-argv recognizer before shell execution. It only advises on positively
recognized operations with an available, non-denied native capability in the
current context. It does not invoke a second tool or ask permission for a
command that will not run. The advisory carries commandExecuted:false,
recommendedTool, and recommendedArgs. No exit code or fabricated result is
returned. The agent must actually call the suggested tool and inspect its
result.

Local operations use typed Git arguments where possible and restricted
read-only Git argv only for known inspection forms. Repository-relative
path operations are routed only at the worktree root. Broad staging,
unstaging, restoring and commits retain the target's confirmation and
preview requirements; no confirm token is automatically supplied.
Remote operations use the GitHub owner's schema and classifier.

Shell remains general-purpose. Unrecognized flags, credential commands,
compound scripts, pipes, redirections, substitutions, globs, alternate
working directories and unsupported operations are not intercepted.
forceShell:true explicitly opts out of advice for exact CLI semantics or
a legitimate unsupported/unavailable operation; it does not bypass existing
shell permission checks or authorize a mutation.

## Surface boundaries

| Surface | Behavior |
| --- | --- |
| Native session shell | Prompt and pre-execution advisory with actual capability inventory and permission checks |
| Native git / lazy github | Existing executors and authorization remain authoritative |
| Code Mode / native adapters | Shared shell leaf when invoked with a suitable native context; independently certify each adapter before claiming parity |
| OXP process | Proactive preference in generated tool description; unchanged process execution/handle contract |
| External GitHub principals | Use independently authorized integration; no implicit access to host gh credentials |
| Existing GitHub-aware web fetch | Unchanged; forceWeb and source-routing advisory remain available |

This is a tool-choice UX mechanism, not a new security boundary. A shell
operation may be independently authorized even when a dedicated tool is
unavailable. Do not advise bypassing a permission denial through another tool.

## Verification

Focused tests cover accepted and abstained command forms, native schemas,
remote classification, repo scope, confirmation guidance, and truthful
metadata. Shell integration tests exercise the real shell leaf on Git Bash,
Windows PowerShell and cmd.exe, verify that no alternate operation or
permission request occurs for an advisory, and verify that forced fallback
executes and uses ordinary permission checks. The OXP description is emitted
via the normal transport-manifest generator.

These are deterministic tests of routing and execution behavior, not
measurements of actual model adoption. Live deployment and provider-by-provider
agent behavior need separate verification.