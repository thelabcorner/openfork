export const desktopNetworkSettingsDict = {
  "settings.oxp.nav": "ChatGPT",
  "settings.oxp.badge": "OXP",
  "settings.oxp.title": "OpenAI Exchange",
  "settings.oxp.description":
    "Connect ChatGPT to OpenFork through OpenAI Exchange Protocol while keeping local access, agent supervision, and delegation explicitly under your control.",
  "settings.oxp.enabled": "Enable OXP",
  "settings.oxp.unavailable": "OXP controls are available only in the desktop app.",
  "settings.oxp.loadFailed": "Could not load OpenAI Exchange settings",
  "settings.oxp.actionFailed": "Could not update OpenAI Exchange",
  "settings.oxp.never": "Never",
  "settings.oxp.connection.title": "ChatGPT connection",
  "settings.oxp.connection.defaultDetail": "Configure the secure tunnel, then connect when you are ready.",
  "settings.oxp.connection.state.disconnected": "Not connected",
  "settings.oxp.connection.state.starting": "Connecting…",
  "settings.oxp.connection.state.connected": "Connected",
  "settings.oxp.connection.state.offline": "Offline — retrying",
  "settings.oxp.connection.state.authFailed": "Authentication failed",
  "settings.oxp.connection.state.unavailable": "Tunnel unavailable",
  "settings.oxp.connection.connect": "Connect",
  "settings.oxp.connection.disconnect": "Disconnect",
  "settings.oxp.connection.working": "Working…",
  "settings.oxp.stat.folders": "Approved folders",
  "settings.oxp.stat.capabilities": "Capabilities",
  "settings.oxp.stat.agentSupport": "Agent policies",
  "settings.oxp.stat.calls": "Operations",
  "settings.oxp.folders.title": "Approved folders",
  "settings.oxp.folders.description":
    "Local projects already added to OpenFork are automatically approved and kept synchronized with OXP. Add extra folders here only when you want ChatGPT to access something outside your OpenFork project list.",
  "settings.oxp.folders.add": "Add extra folder",
  "settings.oxp.folders.empty": "No folders approved",
  "settings.oxp.folders.emptyDescription":
    "Add a project in OpenFork or approve an extra folder to create the local boundary ChatGPT is allowed to address.",
  "settings.oxp.folders.alias": "Folder alias",
  "settings.oxp.folders.rename": "Rename alias",
  "settings.oxp.folders.reveal": "Show in folder",
  "settings.oxp.folders.remove": "Remove folder",
  "settings.oxp.folders.projectManaged": "Synced project",
  "settings.oxp.folders.projectManagedDescription":
    "This folder is automatically approved because it is in the OpenFork project selector. Remove the project there to revoke the automatic approval.",
  "settings.oxp.capabilities.title": "Augmentation capabilities",
  "settings.oxp.capabilities.description":
    "Only capabilities with a live OXP execution surface can be enabled. Planned authorities are shown for architecture visibility but are not callable.",
  "settings.oxp.capability.planned": "Not available yet",
  "settings.oxp.capability.read.title": "Read and search",
  "settings.oxp.capability.read.description":
    "Read files, search content, and inspect project structure and metadata inside approved folders.",
  "settings.oxp.capability.code.title": "Code Mode",
  "settings.oxp.capability.code.description":
    "Run confined JavaScript/TypeScript orchestration. Every capability called from Code still requires its own OXP authority.",
  "settings.oxp.capability.automation.title": "Scheduled automation",
  "settings.oxp.capability.automation.description":
    "Allow ChatGPT through OXP to create durable Scheduled Tasks inside approved folders. This can cause future unattended model execution and is disabled by default.",
  "settings.oxp.capability.write.title": "Edit files",
  "settings.oxp.capability.write.description":
    "Allow verified file edits, patches, and approved file ingress inside approved folders.",
  "settings.oxp.capability.process.title": "Processes",
  "settings.oxp.capability.process.description": "Allow OXP-owned local process execution inside approved folders.",
  "settings.oxp.capability.git.title": "Git",
  "settings.oxp.capability.git.description": "Allow typed Git operations inside approved repository folders.",
  "settings.oxp.capability.integrations.title": "Integrations",
  "settings.oxp.capability.integrations.description":
    "Allow progressive discovery and execution of OpenFork-managed external MCP tools.",
  "settings.oxp.capability.ofxpManagement.title": "Set up OFXP on this machine",
  "settings.oxp.capability.ofxpManagement.description":
    "Allow the OXP agent to enable this installed OpenFork host's dedicated OFXP listener, discover nearby OpenFork peers, and initiate a time-limited pairing ceremony. It cannot install OpenFork, control another host's OFXP, confirm trust, approve roots, or grant peer capabilities.",
  "settings.oxp.capability.browser.title": "Browser",
  "settings.oxp.capability.browser.description":
    "Allow ChatGPT through OXP to control the shared Desktop browser. OXP gets its own connector-owned tabs; user and Session-owned tabs remain isolated unless explicitly claimed.",
  "settings.oxp.capability.filesReceive.title": "Receive files",
  "settings.oxp.capability.filesReceive.description":
    "Allow ChatGPT-native and OpenAI Files API content to be atomically saved into approved folders. Also requires Edit files.",
  "settings.oxp.capability.filesSend.title": "Send files",
  "settings.oxp.capability.filesSend.description":
    "Allow stable regular files from approved folders to be uploaded to the OpenAI Files API. Also requires Read and search.",
  "settings.oxp.agentSupport.title": "Agent support",
  "settings.oxp.agentSupport.description":
    "Configure live OXP supervision, request mediation, delegated-worker authority, and the defaults used when a delegation does not explicitly choose a model or agent.",
  "settings.oxp.agentSupport.sessions.title": "Supervise existing sessions",
  "settings.oxp.agentSupport.globalUsage.title": "Share global usage analytics",
  "settings.oxp.agentSupport.globalUsage.description":
    "Allow OXP to read aggregate model, cost and activity usage across projects. Off by default; this does not grant session, filesystem or process access.",
  "settings.oxp.agentSupport.sessions.description":
    "Allow ChatGPT to inspect and control existing OpenFork sessions within the selected session authority scope.",
  "settings.oxp.agentSupport.sessions.scope.title": "Session access",
  "settings.oxp.agentSupport.sessions.scope.description":
    "All native sessions includes sessions outside approved project roots. Filesystem and process tools retain separate approved-root boundaries.",
  "settings.oxp.agentSupport.sessions.scope.roots": "Approved project roots",
  "settings.oxp.agentSupport.sessions.scope.all": "All native sessions",
  "settings.oxp.agentSupport.requests.title": "Mediate permission and question requests",
  "settings.oxp.agentSupport.requests.description":
    "Allow ChatGPT to mediate native Permission and Question requests for authorized sessions.",
  "settings.oxp.agentSupport.delegation.title": "Delegate to workers",
  "settings.oxp.agentSupport.delegation.description":
    "Allow ChatGPT to create real subordinate OpenFork worker sessions in approved roots.",
  "settings.oxp.agentSupport.defaultModel.title": "Default delegated-worker model",
  "settings.oxp.agentSupport.defaultModel.description":
    "Used for new OXP workers when the delegation does not explicitly select a model. This is a preference, not an allowlist; explicit valid selections still win.",
  "settings.oxp.agentSupport.defaultModel.none": "Choose a model",
  "settings.oxp.agentSupport.defaultAgent.title": "Default delegated-worker agent",
  "settings.oxp.agentSupport.defaultAgent.description":
    "Choose an approved folder, then select the workspace agent used when a new OXP delegation omits an agent. Defaults are scoped per folder.",
  "settings.oxp.agentSupport.defaultAgent.chooseRoot": "Choose folder",
  "settings.oxp.agentSupport.defaultAgent.none": "Choose an agent",
  "settings.oxp.agentSupport.defaultAgent.native": "native default",
  "settings.oxp.agentSupport.nested.title": "Allow nested delegation",
  "settings.oxp.agentSupport.nested.description":
    "Allow delegated OXP workers to create their own subordinate workers while this authority is enabled.",
  "settings.oxp.tunnel.title": "OpenAI Secure MCP Tunnel",
  "settings.oxp.cloudflare.title": "Cloudflare Tunnel backup",
  "settings.oxp.cloudflare.description":
    "An optional, independent connection to ChatGPT. Both tunnels can remain online; choose which connector to use in ChatGPT.",
  "settings.oxp.cloudflare.hostname.title": "Public hostname",
  "settings.oxp.cloudflare.hostname.description":
    "Route your remotely managed Cloudflare Tunnel hostname to http://127.0.0.1:42991.",
  "settings.oxp.cloudflare.hostnamePlaceholder": "mcp.example.com",
  "settings.oxp.cloudflare.tokenTitle": "Cloudflare Tunnel token",
  "settings.oxp.cloudflare.token.description":
    "Stored securely on this device. Leave blank to keep the existing token.",
  "settings.oxp.cloudflare.connection.title": "Backup connection",
  "settings.oxp.cloudflare.connection.description":
    "Save the hostname and token before connecting. Stopping the backup does not affect the OpenAI tunnel.",
  "settings.oxp.cloudflare.save": "Save settings",
  "settings.oxp.cloudflare.saved": "Cloudflare Tunnel settings saved",
  "settings.oxp.cloudflare.url.title": "ChatGPT connector URL",
  "settings.oxp.cloudflare.url.description":
    "Add this as a separate MCP connector in ChatGPT. This is not an automatic failover connection.",
  "settings.oxp.cloudflare.tokenPlaceholder": "Paste remotely managed tunnel token",
  "settings.oxp.cloudflare.tokenSaved": "Saved securely — enter a new token to replace it",
  "settings.oxp.cloudflare.connect": "Start backup",
  "settings.oxp.cloudflare.disconnect": "Stop backup",
  "settings.oxp.cloudflare.copyUrl": "Copy backup URL",
  "settings.oxp.cloudflare.copiedUrl": "Cloudflare backup URL copied",
  "settings.oxp.cloudflare.clearToken": "Remove saved tunnel token",
  "settings.oxp.tunnel.description":
    "Configure the first-party secure tunnel ChatGPT uses to reach this desktop. Secret material never enters renderer persistence.",
  "settings.oxp.attachments.title": "Transport attachments",
  "settings.oxp.attachments.description":
    "Each attachment is an independent tunnel to the same OXP authority. Use a distinct OpenAI tunnel ID or Cloudflare hostname for each connector.",
  "settings.oxp.attachments.summary": "{{active}} of {{total}} attachments active",
  "settings.oxp.attachments.empty": "No transport attachments",
  "settings.oxp.attachments.emptyDescription":
    "Add an OpenAI Secure MCP Tunnel or Cloudflare Tunnel to connect ChatGPT.",
  "settings.oxp.attachments.addOpenai": "Add OpenAI tunnel",
  "settings.oxp.attachments.addCloudflare": "Add Cloudflare Tunnel",
  "settings.oxp.attachments.kind.openai": "OpenAI Secure MCP Tunnel",
  "settings.oxp.attachments.kind.cloudflare": "Cloudflare Tunnel",
  "settings.oxp.attachments.label": "Attachment name",
  "settings.oxp.attachments.labelPlaceholder": "My connector",
  "settings.oxp.attachments.autoConnect": "Connect automatically",
  "settings.oxp.attachments.edit": "Edit attachment",
  "settings.oxp.attachments.delete": "Delete attachment",
  "settings.oxp.attachments.deleteConfirm":
    "Delete {{name}}? This removes only this transport and its saved Cloudflare credentials.",
  "settings.oxp.attachments.saved": "Transport attachment saved",
  "settings.oxp.attachments.deleted": "Transport attachment deleted",
  "settings.oxp.attachments.secretCleared": "Saved attachment credential removed",
  "settings.oxp.attachments.url.title": "ChatGPT connector URL",
  "settings.oxp.attachments.url.description":
    "Available only while this Cloudflare attachment is connected and verified.",
  "settings.oxp.attachments.copyUrl": "Copy connector URL",
  "settings.oxp.attachments.copiedUrl": "Cloudflare connector URL copied",
  "settings.oxp.attachments.error": "Could not update the transport attachment.",
  "settings.oxp.attachments.error.duplicateTunnel": "Another attachment already uses this OpenAI tunnel ID.",
  "settings.oxp.attachments.error.duplicateHostname": "Another attachment already uses this Cloudflare hostname.",
  "settings.oxp.attachments.error.invalid": "Enter a valid attachment name, tunnel ID, or Cloudflare hostname.",
  "settings.oxp.attachments.error.limit": "The maximum number of transport attachments has been reached.",
  "settings.oxp.attachments.error.notFound":
    "This transport attachment no longer exists. Refresh the settings and try again.",
  "settings.oxp.attachments.error.malformed":
    "The saved transport attachment state is invalid. Repair it before continuing.",
  "settings.oxp.endpoint.ready": "Endpoint ready",
  "settings.oxp.endpoint.notReady": "Endpoint stopped",
  "settings.oxp.tunnel.id.title": "Tunnel ID",
  "settings.oxp.tunnel.id.description":
    "The OpenAI tunnel identifier assigned to this connector. Expected format: tunnel_ followed by 32 hexadecimal characters.",
  "settings.oxp.tunnel.id.placeholder": "tunnel_…",
  "settings.oxp.openai.apiKey.title": "OpenAI API key",
  "settings.oxp.openai.apiKey.description":
    "One OXP credential shared by the Secure MCP Tunnel and OpenAI API capabilities such as Files. Stored in OS-backed secure storage; it is never persisted by the renderer or placed on the tunnel command line. Restricted keys must authorize every OXP OpenAI endpoint you enable.",
  "settings.oxp.openai.apiKey.unavailable":
    "OS-backed secure storage is unavailable, so the OXP OpenAI credential cannot be saved.",
  "settings.oxp.openai.apiKey.unreadable":
    "The existing encrypted OXP credential state cannot be decrypted by this OS account. Reset it before saving a new key. Reset removes only the unreadable OXP credential state.",
  "settings.oxp.openai.apiKey.placeholder": "sk-…",
  "settings.oxp.openai.apiKey.replacePlaceholder": "Saved — enter a new key to replace it",
  "settings.oxp.openai.apiKeySaved": "OXP OpenAI API key saved securely",
  "settings.oxp.openai.apiKey.clear": "Remove saved key",
  "settings.oxp.openai.apiKey.reset": "Reset unreadable credentials",
  "settings.oxp.openai.apiKey.resetSuccess": "Unreadable OXP credential state reset",
  "settings.oxp.lifecycle.title": "Background behavior",
  "settings.oxp.lifecycle.description":
    "Choose when the desktop keeps the connector available without requiring an open settings window.",
  "settings.oxp.lifecycle.autoConnect.title": "Connect automatically",
  "settings.oxp.lifecycle.autoConnect.description":
    "Bring the secure tunnel online automatically after the desktop runtime is ready.",
  "settings.oxp.lifecycle.launchAtLogin.title": "Start when I sign in",
  "settings.oxp.lifecycle.launchAtLogin.description":
    "Register OpenFork to start for this user when the operating system signs in.",
  "settings.oxp.lifecycle.startHidden.title": "Start hidden",
  "settings.oxp.lifecycle.startHidden.description":
    "Start the desktop without opening a window when launch-at-login is enabled.",
  "settings.oxp.lifecycle.closeToTray.title": "Keep running when the window closes",
  "settings.oxp.lifecycle.closeToTray.description":
    "Closing the window keeps OXP available in the background instead of quitting the desktop runtime.",
  "settings.oxp.migration.title": "Standalone localMCP migration",
  "settings.oxp.migration.description":
    "Bring approved folders, capability grants, tunnel identity, and background preferences into OpenFork without copying standalone credentials.",
  "settings.oxp.migration.state.imported": "Imported",
  "settings.oxp.migration.state.retired": "Standalone disabled",
  "settings.oxp.migration.import.title": "Import localMCP configuration",
  "settings.oxp.migration.import.description":
    "Auto-import finds the standalone localMCP-chat.json in its app-data folder. Manual import lets you choose it yourself. OXP revalidates every folder and imports only documented non-secret settings; API keys are never copied.",
  "settings.oxp.migration.import.auto": "Auto-import",
  "settings.oxp.migration.import.manual": "Manual import",
  "settings.oxp.migration.importedToast": "localMCP configuration imported",
  "settings.oxp.migration.retire.title": "Disable standalone auto-start",
  "settings.oxp.migration.retire.ready":
    "OXP has a verified live tunnel. You can now turn off the imported standalone connector's automatic startup and connection preferences.",
  "settings.oxp.migration.retire.blocked":
    "Available only after importing localMCP and establishing a verified live OXP tunnel connection.",
  "settings.oxp.migration.retire.retired":
    "The imported standalone configuration no longer requests launch-at-login, hidden startup, auto-connect, or close-to-tray behavior.",
  "settings.oxp.migration.retire.action": "Disable standalone",
  "settings.oxp.migration.retiredToast": "Standalone localMCP automatic startup disabled",
  "settings.oxp.activity.title": "Activity and diagnostics",
  "settings.oxp.activity.description":
    "Inspect a compact, non-secret summary of connector health and recent OXP activity.",
  "settings.oxp.activity.export": "Export diagnostics",
  "settings.oxp.activity.exported": "OXP diagnostics exported",
  "settings.oxp.activity.handshake": "Last verified handshake",
  "settings.oxp.activity.lastRequest": "Last tunnel request",
  "settings.oxp.activity.lastOperation": "Last OXP operation",
  "settings.oxp.activity.failures": "Failures",

  "settings.ofxp.title": "OpenFork Network",
  "settings.ofxp.enable": "Enabled",
  "settings.ofxp.description":
    "Pair trusted OpenFork runtimes and grant only the roots and capabilities each peer may use. Pairing proves identity; authority remains explicit, directional, and revocable.",
  "settings.ofxp.loading": "Loading OpenFork Network…",
  "settings.ofxp.loadFailed": "Could not load OpenFork Network",
  "settings.ofxp.actionFailed": "Could not update OpenFork Network",
  "settings.ofxp.refresh": "Refresh",
  "settings.ofxp.retry": "Retry",
  "settings.ofxp.thisDevice": "This OpenFork runtime",
  "settings.ofxp.never": "Never",
  "settings.ofxp.runtime.unknown": "OpenFork",
  "settings.ofxp.runtime.ready": "Listening on port {{port}} · Peer {{id}}",
  "settings.ofxp.runtime.disabled": "Peer networking is off. No OFXP listener or discovery work is running.",
  "settings.ofxp.runtime.backend": "Managed backend · {{name}}",
  "settings.ofxp.runtime.enableNote":
    "Enabling starts a narrow OFXP listener and local-network discovery on this backend. The host operating system may request firewall permission.",
  "settings.ofxp.rotation.action": "Rotate identity",
  "settings.ofxp.rotation.confirmTitle": "Rotate this runtime’s cryptographic identity?",
  "settings.ofxp.rotation.confirmDescription":
    "This replaces the local OFXP key and restarts peer networking. Other runtimes will see a new peer ID. Authority they granted to the old identity is never transferred automatically; each remote runtime must freshly verify this replacement and it starts with no access there.",
  "settings.ofxp.rotation.confirm": "Confirm identity rotation",
  "settings.ofxp.rotation.rotated": "OFXP identity rotated",
  "settings.ofxp.rotation.activeTitle": "Fresh verification window active",
  "settings.ofxp.rotation.activeDescription":
    "This runtime replaced peer {{peer}}. Until {{time}}, fresh pairing can prove old-key continuity. Every remote confirmation still requires matching the SAS, revokes the old trusted identity when known, and creates this replacement with no capabilities or approved roots.",
  "settings.ofxp.rotation.expiredTitle": "Identity rotation awaits finalization",
  "settings.ofxp.rotation.expiredDescription":
    "The continuity proof from {{peer}} expired at {{time}} and is no longer offered to peers. Its durable journal remains intentionally pinned until you finalize this rotation; another identity rotation is blocked meanwhile.",
  "settings.ofxp.rotation.finish": "Finish rotation",
  "settings.ofxp.rotation.clearExpired": "Clear expired rotation",
  "settings.ofxp.rotation.finalizeTitle": "Finish identity rotation now?",
  "settings.ofxp.rotation.finalizeDescription":
    "This permanently clears the remaining old-key continuity proof before its deadline. Peers that have not yet verified this replacement will no longer be able to prove continuity from the old identity; they can still pair as a fresh deny-by-default peer.",
  "settings.ofxp.rotation.finalizeExpiredTitle": "Clear the expired rotation journal?",
  "settings.ofxp.rotation.finalizeExpiredDescription":
    "The old-key continuity proof is already unusable. Finalizing clears only that expired journal, preserves the current identity, and allows a future identity rotation.",
  "settings.ofxp.rotation.finalizeConfirm": "Finalize rotation",
  "settings.ofxp.rotation.finalized": "OFXP identity rotation finalized",
  "settings.ofxp.stats.trusted": "Trusted peers",
  "settings.ofxp.stats.online": "Present now",
  "settings.ofxp.stats.nearby": "Nearby",
  "settings.ofxp.stats.authorized": "With authority",
  "settings.ofxp.pairing.title": "Verify pairing",
  "settings.ofxp.pairing.description":
    "Pairing establishes cryptographic identity continuity only. The peer receives no capabilities until you grant them separately.",
  "settings.ofxp.pairing.pending": "Action required",
  "settings.ofxp.pairing.compare": "Compare this code on both devices. Confirm only when every character matches.",
  "settings.ofxp.pairing.continuityTitle": "Identity rotation claim",
  "settings.ofxp.pairing.continuityDescription":
    "This peer claims cryptographic continuity from {{peer}} until {{time}}. The claim is not accepted by this screen alone: confirmation verifies it against durable old trust after the SAS matches. A valid known replacement revokes the old identity and starts with no access; an unknown old identity is treated as a fresh deny-by-default pairing.",
  "settings.ofxp.pairing.expires": "Pairing expires {{time}}",
  "settings.ofxp.pairing.confirm": "Codes match",
  "settings.ofxp.pairing.codeLabel": "Pairing verification code {{code}}",
  "settings.ofxp.peers.title": "Trusted peers",
  "settings.ofxp.peers.description":
    "Trusted identity is durable, but access is not implied. Expand a peer to manage its explicit inbound authority and approved roots.",
  "settings.ofxp.peers.empty": "No trusted peers yet",
  "settings.ofxp.peers.emptyDescription":
    "Enable the network, discover another OpenFork runtime, and verify a pairing code to establish trust.",
  "settings.ofxp.peers.identityChanged": "Identity changed",
  "settings.ofxp.peers.authorized": "Authorized",
  "settings.ofxp.peers.expired": "Expired",
  "settings.ofxp.peers.connected": "Connected",
  "settings.ofxp.peers.online": "Discovered",
  "settings.ofxp.peers.offline": "Not currently present",
  "settings.ofxp.peers.rootsCount": "Roots {{count}}",
  "settings.ofxp.peers.grantsCount": "Configured capabilities {{count}}",
  "settings.ofxp.peer.fingerprint": "Identity fingerprint",
  "settings.ofxp.peer.paired": "Paired",
  "settings.ofxp.peer.lastSeen": "Last seen",
  "settings.ofxp.peer.version": "OpenFork version",
  "settings.ofxp.peer.protocol": "Protocol",
  "settings.ofxp.peer.endpoint": "Authenticated endpoint",
  "settings.ofxp.peer.rekey.title": "Peer authority is locked",
  "settings.ofxp.peer.rekey.description":
    "OpenFork requires identity verification again before this peer can use authority. Revoke this trust record and pair the current identity before granting access again.",
  "settings.ofxp.peer.expiry.title": "Time-bounded authority",
  "settings.ofxp.peer.expiry.description":
    "This grant expires {{time}}. Capability edits preserve that deadline automatically.",
  "settings.ofxp.peer.expiry.expiredDescription":
    "This grant expired {{time}}. Its configured capabilities are inactive until the grant lifetime is explicitly renewed.",
  "settings.ofxp.peer.rootScope.title": "Root-scoped authority is inactive",
  "settings.ofxp.peer.rootScope.description":
    "This peer has configured capabilities that require an approved root. Approve a project or folder before those capabilities can authorize operations.",
  "settings.ofxp.activity.title": "Latest activity",
  "settings.ofxp.activity.description":
    "Most recent bounded OFXP receipt for this peer. No Session, transcript, target, or digest history is loaded.",
  "settings.ofxp.activity.state.admitted": "Admitted",
  "settings.ofxp.activity.state.started": "Started",
  "settings.ofxp.activity.state.committed": "Committed",
  "settings.ofxp.activity.state.failed": "Failed",
  "settings.ofxp.activity.state.cancelled": "Cancelled",
  "settings.ofxp.activity.commit.safeRead": "Safe read",
  "settings.ofxp.activity.commit.idempotent": "Idempotent mutation",
  "settings.ofxp.activity.commit.nonIdempotent": "Non-idempotent mutation",
  "settings.ofxp.activity.commit.durableStart": "Durable start",
  "settings.ofxp.presets.title": "Reset peer access",
  "settings.ofxp.presets.description":
    "Clear all grants for this peer. Messaging and worker delegation are not available in this OFXP runtime.",
  "settings.ofxp.presets.none": "No access",
  "settings.ofxp.roots.title": "Approved roots",
  "settings.ofxp.roots.description":
    "Only explicit roots are addressable by this peer. Canonical host paths stay local; the peer receives stable aliases instead.",
  "settings.ofxp.roots.pick": "Approve folder for OFXP peer",
  "settings.ofxp.roots.remove": "Remove approved root",
  "settings.ofxp.roots.removeNamed": "Remove approved root {{alias}}",
  "settings.ofxp.roots.approvedAt": "Approved {{time}}",
  "settings.ofxp.roots.source.project": "Project",
  "settings.ofxp.roots.source.manual": "Folder",
  "settings.ofxp.roots.chooseProject": "Choose OpenFork project",
  "settings.ofxp.roots.approveProject": "Approve project",
  "settings.ofxp.roots.addFolder": "Add folder",
  "settings.ofxp.capabilities.title": "Capability authority",
  "settings.ofxp.capabilities.description":
    "Each control grants this peer one directional capability. Everything remains denied by default.",
  "settings.ofxp.capability.read.title": "Read and search",
  "settings.ofxp.capability.read.description":
    "Allow this peer to read, search, and inspect content inside its approved roots.",
  "settings.ofxp.capability.code.title": "Code Mode",
  "settings.ofxp.capability.code.description":
    "Allow confined JavaScript/TypeScript orchestration. Every capability called from Code still requires its own peer grant.",
  "settings.ofxp.capability.write.title": "Edit files",
  "settings.ofxp.capability.write.description": "Allow this peer to create and modify files inside its approved roots.",
  "settings.ofxp.capability.git.title": "Git",
  "settings.ofxp.capability.git.description":
    "Allow this peer to invoke the typed Git capability inside approved repositories.",
  "settings.ofxp.capability.process.title": "Processes",
  "settings.ofxp.capability.process.description":
    "Allow this peer to execute approved local processes scoped to approved roots.",
  "settings.ofxp.capability.integrations.title": "Integrations",
  "settings.ofxp.capability.integrations.description":
    "Allow this peer to discover and invoke OpenFork-managed external integrations when policy permits.",
  "settings.ofxp.capability.browser.title": "Browser",
  "settings.ofxp.capability.browser.description":
    "Allow this peer to use the OpenFork browser capability under its normal ownership boundaries.",
  "settings.ofxp.capability.filesReceive.title": "Receive files",
  "settings.ofxp.capability.filesReceive.description":
    "Allow files supplied by this peer to enter approved roots through the bounded file-ingress surface.",
  "settings.ofxp.capability.filesSend.title": "Send files",
  "settings.ofxp.capability.filesSend.description":
    "Allow this peer to retrieve eligible files from approved roots through the bounded file-egress surface.",
  "settings.ofxp.capability.automation.title": "Scheduled automation",
  "settings.ofxp.capability.automation.description":
    "Allow this peer to create or manage supported durable automation inside approved roots.",
  "settings.ofxp.capability.messaging.title": "Peer messaging",
  "settings.ofxp.capability.messaging.unavailable":
    "Unavailable: this runtime has no durable peer-message dispatcher, so no message actions are advertised or executed.",
  "settings.ofxp.capability.supervision.title": "Session supervision",
  "settings.ofxp.capability.supervision.description":
    "Allow inspection and basic lifecycle controls for existing sessions only when their targets resolve under approved roots.",
  "settings.ofxp.capability.sessionControl.title": "Session control",
  "settings.ofxp.capability.sessionControl.description":
    "Allow this peer to select the model, steer, send prompts to, wait for turns from, promote running subagent jobs, update todos on, and delete existing sessions under approved roots. Session supervision must also be enabled.",
  "settings.ofxp.capability.requests.title": "Request supervision",
  "settings.ofxp.capability.requests.description":
    "Allow this peer to list and settle Permission or Question requests in approved-root Sessions. Session supervision must also be enabled.",
  "settings.ofxp.capability.delegation.title": "Worker delegation",
  "settings.ofxp.capability.delegation.unavailable":
    "Unavailable: OFXP has no peer-owned durable worker lifecycle. OXP connector workers are not exposed as remote peer workers.",
  "settings.ofxp.capability.nested.title": "Nested delegation",
  "settings.ofxp.capability.nested.unavailable":
    "Unavailable: nested worker delegation is denied because remote worker ownership is not implemented.",
  "settings.ofxp.revoke.title": "Revoke peer trust",
  "settings.ofxp.revoke.description":
    "Immediately deny this identity and remove it from active trusted peers. Its stored authority can no longer be used; pairing the identity again resets grants and approved roots to deny-by-default.",
  "settings.ofxp.revoke.action": "Revoke peer",
  "settings.ofxp.revoke.confirm": "Confirm revoke",
  "settings.ofxp.revoke.revoked": "Peer trust revoked",
  "settings.ofxp.nearby.title": "Nearby OpenFork runtimes",
  "settings.ofxp.nearby.description":
    "Link-local discovery shows untrusted OFXP candidates only. Discovery is not authorization.",
  "settings.ofxp.nearby.degraded": "Discovery degraded",
  "settings.ofxp.nearby.disabled": "Network disabled",
  "settings.ofxp.nearby.disabledDescription":
    "Enable OpenFork Network to listen for OFXP and discover peers on the local network.",
  "settings.ofxp.nearby.empty": "No nearby peers found",
  "settings.ofxp.nearby.emptyDescription": "OpenFork will keep observing the local network while OFXP is enabled.",
  "settings.ofxp.nearby.peer": "Peer {{id}}",
  "settings.ofxp.nearby.meta": "OpenFork v{{version}} · Endpoints {{count}}",
  "settings.ofxp.nearby.pair": "Pair",
  "settings.ofxp.nearby.unavailable": "Pairing unavailable",
  "settings.ofxp.connections.title": "App server connections",
  "settings.ofxp.connections.description":
    "These choose which OpenFork backend this app manages. They are separate from OFXP peer trust and never grant peer capabilities by themselves.",
  "settings.ofxp.connections.viewing": "Network view",
  "settings.ofxp.connections.backends": "Backends",
  "settings.ofxp.connections.reachable": "Reachable",
  "settings.ofxp.connections.identities": "OFXP identities",
  "settings.ofxp.connections.trusted": "Trusted matches",
  "settings.ofxp.connections.activeBackend": "Active backend",
  "settings.ofxp.connections.managingHere": "Managing here",
  "settings.ofxp.connections.local": "Local sidecar",
  "settings.ofxp.connections.wsl": "WSL",
  "settings.ofxp.connections.ssh": "SSH",
  "settings.ofxp.connections.http": "Remote HTTP",
  "settings.ofxp.connections.networkIdentity": "OpenFork Network identity",
  "settings.ofxp.connections.checkingIdentity": "Checking identity…",
  "settings.ofxp.connections.identityUnavailable": "OFXP identity unavailable",
  "settings.ofxp.connections.networkOff": "OFXP disabled on this backend",
  "settings.ofxp.connections.protocolMismatch": "OFXP protocol mismatch",
  "settings.ofxp.connections.self": "This runtime",
  "settings.ofxp.connections.discovered": "Discovered · not trusted",
  "settings.ofxp.connections.discoveredUnavailable": "Discovered · pairing unavailable",
  "settings.ofxp.connections.pairing": "Identity verification pending",
  "settings.ofxp.connections.trustedPeer": "Matches trusted peer identity",
  "settings.ofxp.connections.authorizedPeer": "Matches trusted identity · capabilities configured",
  "settings.ofxp.connections.awaitingDiscovery": "OFXP identity available · awaiting discovery",
  "settings.ofxp.connections.checkingRelationship": "Checking network relationship…",
  "settings.ofxp.connections.enableToCorrelate": "OFXP identity available · enable this network to correlate",
  "settings.ofxp.connections.unreachable": "Backend unreachable",
  "settings.ofxp.connections.peerID": "Peer {{id}}",
  "settings.ofxp.connections.manage": "Manage here",
  "settings.ofxp.connections.use": "Use backend",
  "settings.ofxp.connections.verify": "Verify identity",
  "settings.ofxp.connections.review": "Review code",
  "settings.ofxp.connections.manageTrust": "Manage trust",
  "settings.ofxp.connections.enableNetwork": "Enable network",
  "settings.ofxp.connections.verifiedIdentity": "OFXP identity available",
  "settings.ofxp.connections.previewNotice":
    "Saving this server adds backend transport only. Pairing and capability authority remain explicit OpenFork Network actions.",
} as const
