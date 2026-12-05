const PUBLIC_MESSAGES = [
  /^Tunnel ID must use the tunnel_<32 lowercase hex> format\.$/,
  /^Enable OXP before connecting the Secure MCP Tunnel\.$/,
  /^Save a valid OpenAI Secure MCP Tunnel ID first\.$/,
  /^Save an OXP OpenAI API key first\.$/,
  /^Secure OS credential storage is unavailable\.$/,
  /^Secure credential state is unavailable; refusing to overwrite it\.$/,
  /^OpenAI tunnel-client is not installed in this OpenFork build\.$/,
  /^Enter a valid OpenAI Secure MCP Tunnel ID\.$/,
  /^Save an OXP OpenAI API key before connecting\.$/,
  /^The previous tunnel client process tree could not be proven stopped\.$/,
  /^Credential alias is already in use$/,
  /^Credential reference is unavailable$/,
  /^Credential service must be one HTTPS origin$/,
  /^Credential header name is not allowed$/,
  /^Invalid credential (?:alias|service origin|header name|prefix|account label|secret|reference)$/,
] as const

const ATTACHMENT_VALIDATION_CODES = new Set([
  "OXP_ATTACHMENT_INVALID",
  "OXP_ATTACHMENT_KIND_MISMATCH",
  "OXP_ATTACHMENT_TUNNEL_ID_INVALID",
  "OXP_ATTACHMENT_HOSTNAME_INVALID",
  "OXP_ATTACHMENT_KIND_INVALID",
  "OXP_ATTACHMENTS_LIMIT",
  "OXP_ATTACHMENT_DUPLICATE_ID",
  "OXP_ATTACHMENT_DUPLICATE_TUNNEL_ID",
  "OXP_ATTACHMENT_DUPLICATE_HOSTNAME",
  "OXP_ATTACHMENTS_VERSION_UNSUPPORTED",
  "OXP_ATTACHMENTS_FILE_TOO_LARGE",
  "OXP_ATTACHMENT_NOT_FOUND",
])

const GENERIC = "OpenAI Exchange operation failed. No privileged error details were exposed."

export function projectOxpIpcError(error: unknown) {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : ""
  if (PUBLIC_MESSAGES.some((pattern) => pattern.test(message))) return new Error(message)
  if (ATTACHMENT_VALIDATION_CODES.has(message)) return new Error(message)
  if (/^(Invalid|Unknown) (?:OXP|OpenAI Exchange)/.test(message)) return new Error("Invalid OpenAI Exchange input.")
  return new Error(GENERIC)
}
