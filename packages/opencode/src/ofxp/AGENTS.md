# OFXP peer-tool executable parity

Read the root/package `AGENTS.md` and
`docs/architecture/tool-surface-parity.md` before changing peer discovery,
capability catalogs, or dispatch.

- A peer-advertised tool/action must resolve to a **real executable** shared
  owner under cryptographically established peer authority. No catalog-only,
  self-referential broker, or fabricated Session coverage.
- Compare `src/exchange/tool-coverage.ts` semantic dispositions to the actual
  peer dispatcher. Record pending, unsupported, intrinsic and exceptional
  operations honestly; distinguish capabilities from supervision/delegation.
- Preserve root/peer-scoped grants, identity, replay/idempotency, cancellation,
  laziness, and denial/revocation. Never inherit the remote host's credentials.
- Request supervision requires both `requestSupervision` and
  `sessionSupervision=approved-roots`, an existing Session beneath the selected
  root, native Permission/Question ownership, and commit/egress revalidation.
  Non-idempotent replies must claim a durable invocation receipt at the native
  settlement boundary and return ambiguous state after post-boundary cancel.
- Session lifecycle operations must resolve the real Session beneath the
  selected root and route through the target's native Session control owner;
  revalidate peer/root authority at the commit guard and retain OFXP supervisor
  provenance for any derived turn.
- Remote prompt operations (`session.steer`, `session.send`, `session.turn`)
  require the separate deny-by-default `sessionControl` grant in addition to
  approved-root Session supervision. Preserve true OFXP peer provenance, claim
  receipts at the native prompt-admission boundary, and report an ambiguous
  commit when a `turn` waiter is cancelled after admission.
- Remote todo inspection is Session-supervision scoped. Todo updates require
  the additional default-off `sessionControl` grant, bounded todo input, and a
  durable invocation receipt claimed at the native Todo service update guard.
- Remote checkpoint reads must pin `from` and `across` to the admitted Session.
  Do not expose restore through this adapter until its complete filesystem
  write set is preflighted and revalidated against the approved OFXP root.
- Remote recursive Session deletion requires `sessionControl`, a complete
  bounded descendant scan, root containment for every child, and a repeated
  scan at the native commit guard before calling the lifecycle owner.
- Require executable peer-path tests and negative grants tests for changes,
  alongside normal Session/OXP/ACP/MCP matrix review.
