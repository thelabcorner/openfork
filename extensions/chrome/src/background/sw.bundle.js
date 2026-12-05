(() => {
  var __defProp = Object.defineProperty;
  var __getOwnPropNames = Object.getOwnPropertyNames;
  var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
  var __hasOwnProp = Object.prototype.hasOwnProperty;
  function __accessProp(key) {
    return this[key];
  }
  var __toCommonJS = (from) => {
    var entry = (__moduleCache ??= new WeakMap).get(from), desc;
    if (entry)
      return entry;
    entry = __defProp({}, "__esModule", { value: true });
    if (from && typeof from === "object" || typeof from === "function") {
      for (var key of __getOwnPropNames(from))
        if (!__hasOwnProp.call(entry, key))
          __defProp(entry, key, {
            get: __accessProp.bind(from, key),
            enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable
          });
    }
    __moduleCache.set(from, entry);
    return entry;
  };
  var __moduleCache;
  var __returnValue = (v) => v;
  function __exportSetter(name, newValue) {
    this[name] = __returnValue.bind(null, newValue);
  }
  var __export = (target, all) => {
    for (var name in all)
      __defProp(target, name, {
        get: all[name],
        enumerable: true,
        configurable: true,
        set: __exportSetter.bind(all, name)
      });
  };

  // src/background/sw.ts
  var exports_sw = {};
  __export(exports_sw, {
    abortBrokerRequest: () => abortBrokerRequest,
    dispatchOperation: () => dispatchOperation,
    getActiveTabIconController: () => getActiveTabIconController,
    getDebuggerManager: () => getDebuggerManager,
    getNativePort: () => getNativePort,
    handleBrokerRequest: () => handleBrokerRequest,
    toBrokerErrorBody: () => toBrokerErrorBody
  });

  // src/shared/protocol.ts
  var NATIVE_HOST_NAME = "com.opencode.desktop";
  var NATIVE_MESSAGE_MAX_HOST_TO_EXT_BYTES = 1 * 1024 * 1024;
  var NATIVE_MESSAGE_MAX_EXT_TO_HOST_BYTES = 64 * 1024 * 1024;
  var OPERATION_NAMES = [
    "status",
    "open",
    "claim",
    "set_tab_owner",
    "navigate",
    "resize",
    "set_appearance",
    "snapshot",
    "screenshot",
    "visual_capture",
    "visual_diff",
    "visual_record",
    "visual_history",
    "visual_artifact",
    "click",
    "type",
    "press",
    "scroll",
    "evaluate",
    "wait_for",
    "recording_start",
    "recording_stop",
    "close",
    "highlight",
    "annotate",
    "query",
    "profiler_start",
    "profiler_stop",
    "react_inspect",
    "refresh",
    "duplicate",
    "set_muted",
    "open_devtools",
    "hard_reload",
    "clear_cookies",
    "clear_cache",
    "extensions_list",
    "extension_set_enabled"
  ];
  var isBrokerOperationName = (value) => typeof value === "string" && OPERATION_NAMES.includes(value);
  var isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
  var isBrokerRequest = (value) => {
    if (!isRecord(value))
      return false;
    if (typeof value.requestId !== "string" || value.requestId.length === 0)
      return false;
    const internal = isRecord(value.control) && value.control.kind === "user-assignment" && value.sessionId === undefined && value.principal === undefined && isRecord(value.operation) && value.operation.name === "set_tab_owner" && isRecord(value.operation.input) && typeof value.operation.input.tabId === "string" && value.operation.input.tabId.length > 0 && value.tabId === value.operation.input.tabId;
    if (value.control !== undefined && !internal)
      return false;
    const sessionId = value.sessionId;
    if (sessionId !== undefined && (typeof sessionId !== "string" || !sessionId))
      return false;
    const principal = value.principal;
    if (principal !== undefined) {
      if (!isRecord(principal))
        return false;
      if (principal.kind === "session") {
        if (typeof principal.sessionId !== "string" || !principal.sessionId)
          return false;
        if (sessionId !== undefined && sessionId !== principal.sessionId)
          return false;
      } else if (principal.kind === "external") {
        if (typeof principal.principalId !== "string" || !principal.principalId || sessionId !== undefined)
          return false;
      } else
        return false;
    } else if (!internal && (typeof sessionId !== "string" || !sessionId))
      return false;
    if (typeof value.windowId !== "string" || value.windowId.length === 0)
      return false;
    if (value.messageId !== undefined && (typeof value.messageId !== "string" || !value.messageId))
      return false;
    if (value.workspaceId !== undefined && typeof value.workspaceId !== "string")
      return false;
    if (value.directory !== undefined && typeof value.directory !== "string")
      return false;
    if (value.toolCallId !== undefined && typeof value.toolCallId !== "string")
      return false;
    if (typeof value.timeoutMs !== "number" || !Number.isFinite(value.timeoutMs) || value.timeoutMs <= 0)
      return false;
    if (!isRecord(value.operation))
      return false;
    if (!isBrokerOperationName(value.operation.name))
      return false;
    if (!("input" in value.operation))
      return false;
    if (value.tabId !== undefined && typeof value.tabId !== "string")
      return false;
    return true;
  };

  // src/shared/restricted-page.ts
  var RESTRICTED_SCHEMES = [
    "chrome:",
    "chrome-extension:",
    "chrome-untrusted:",
    "chrome-search:",
    "devtools:",
    "edge:",
    "view-source:"
  ];
  var RESTRICTED_PAGE_MESSAGE = "This browser tab is a browser internal or extension page that OpenFork cannot inspect or control. Open a normal web page (for example with browser_open) and retry.";
  function isRestrictedTabUrl(url) {
    if (typeof url !== "string" || url.length === 0)
      return false;
    const lower = url.toLowerCase();
    if (lower === "about:blank")
      return false;
    if (lower.startsWith("about:"))
      return true;
    return RESTRICTED_SCHEMES.some((scheme) => lower.startsWith(scheme));
  }
  function isRestrictedPageError(message) {
    if (typeof message !== "string")
      return false;
    const lower = message.toLowerCase();
    if (lower.includes("chrome-extension:// url of different extension"))
      return true;
    if (lower.includes("chrome-extension:// url of a different extension"))
      return true;
    if (!lower.includes("cannot access"))
      return false;
    return lower.includes("chrome-extension://") || lower.includes("chrome://") || lower.includes("restricted");
  }

  // src/background/debugger.ts
  class DebuggerError extends Error {
    tag;
    retryable;
    constructor(tag, message, retryable) {
      super(message);
      this.name = tag;
      this.tag = tag;
      this.retryable = retryable;
    }
  }

  class BrowserDebuggerConflictError extends DebuggerError {
    constructor(message = "The guest debugger is unavailable (DevTools open or debugger already attached)") {
      super("BrowserDebuggerConflict", message, false);
    }
  }

  class BrowserNotAttachedError extends DebuggerError {
    constructor(message = "The browser tab is not attached via chrome.debugger") {
      super("BrowserNotAttached", message, true);
    }
  }

  class BrowserRestrictedPageError extends DebuggerError {
    constructor(message = "This browser tab is a browser internal or extension page that OpenFork cannot inspect or control.") {
      super("BrowserUnsupportedOperation", message, false);
    }
  }

  class DebuggerManager {
    attached = new Map;
    attaching = new Map;
    eventListeners = new Set;
    detachListeners = new Set;
    opts;
    constructor(opts) {
      this.opts = opts;
      this.opts.debuggerApi.onDetach.addListener(this.handleDebuggerDetach);
    }
    dispose() {
      this.opts.debuggerApi.onDetach.removeListener(this.handleDebuggerDetach);
      if (this.eventListeners.size > 0)
        this.opts.debuggerApi.onEvent.removeListener(this.handleDebuggerEvent);
      this.eventListeners.clear();
      this.detachListeners.clear();
    }
    onEvent(listener) {
      if (this.eventListeners.size === 0)
        this.opts.debuggerApi.onEvent.addListener(this.handleDebuggerEvent);
      this.eventListeners.add(listener);
      return () => {
        this.eventListeners.delete(listener);
        if (this.eventListeners.size === 0)
          this.opts.debuggerApi.onEvent.removeListener(this.handleDebuggerEvent);
      };
    }
    onDetach(listener) {
      this.detachListeners.add(listener);
      return () => {
        this.detachListeners.delete(listener);
      };
    }
    getAttachedTabIds() {
      return [...this.attached.keys()];
    }
    isAttached(tabId) {
      return this.attached.has(tabId);
    }
    async attach(tabId) {
      if (this.attached.has(tabId))
        return;
      const pending = this.attaching.get(tabId);
      if (pending)
        return pending;
      const attach = new Promise((resolve, reject) => {
        this.opts.debuggerApi.attach({ tabId }, "1.3", () => {
          const err = this.opts.runtime.lastError;
          if (err) {
            const msg = err.message ?? "unknown debugger error";
            if (isRestrictedPageError(msg)) {
              reject(new BrowserRestrictedPageError);
            } else if (/another debugger/i.test(msg) || /already attached/i.test(msg)) {
              reject(new BrowserDebuggerConflictError(msg));
            } else if (/no tab with id/i.test(msg)) {
              reject(new BrowserNotAttachedError(`No tab with id ${tabId}: ${msg}`));
            } else {
              reject(new DebuggerError("BrowserOperationFailed", msg, true));
            }
            return;
          }
          this.attached.set(tabId, { tabId });
          this.opts.log?.("debugger attached", { tabId });
          resolve();
        });
      });
      this.attaching.set(tabId, attach);
      try {
        await attach;
      } finally {
        if (this.attaching.get(tabId) === attach)
          this.attaching.delete(tabId);
      }
    }
    async detach(tabId) {
      const pending = this.attaching.get(tabId);
      if (pending)
        await pending.catch(() => {
          return;
        });
      const entry = this.attached.get(tabId);
      if (!entry)
        return;
      this.attached.delete(tabId);
      await new Promise((resolve) => {
        this.opts.debuggerApi.detach({ tabId }, () => {
          this.opts.runtime.lastError;
          this.opts.log?.("debugger detached", { tabId });
          resolve();
        });
      });
    }
    async detachAll() {
      const ids = [...this.attached.keys()];
      await Promise.all(ids.map((id) => this.detach(id)));
    }
    async sendCommand(tabId, method, params, opts) {
      if (!this.attached.has(tabId))
        throw new BrowserNotAttachedError;
      const effectiveTarget = opts?.sessionId ? { tabId, sessionId: opts.sessionId } : { tabId };
      return await new Promise((resolve, reject) => {
        this.opts.debuggerApi.sendCommand(effectiveTarget, method, params, (result) => {
          const err = this.opts.runtime.lastError;
          if (err) {
            const msg = err.message ?? `CDP ${method} failed`;
            if (isRestrictedPageError(msg))
              reject(new BrowserRestrictedPageError);
            else if (/not attached/i.test(msg))
              reject(new BrowserNotAttachedError(msg));
            else if (/another debugger/i.test(msg) || /already attached/i.test(msg))
              reject(new BrowserDebuggerConflictError(msg));
            else
              reject(new DebuggerError("BrowserOperationFailed", msg, true));
            return;
          }
          resolve(result);
        });
      });
    }
    handleDebuggerEvent = (source, method, params) => {
      if (!this.attached.has(source.tabId))
        return;
      for (const listener of this.eventListeners)
        listener(source.tabId, method, params);
    };
    handleDebuggerDetach = (source, reason) => {
      this.attached.delete(source.tabId);
      for (const listener of this.detachListeners)
        listener(source.tabId, reason);
      this.opts.log?.("debugger onDetach", { tabId: source.tabId, reason });
    };
  }

  // src/background/native-port.ts
  class NativePortV2 {
    opts;
    port = null;
    pending = new Map;
    pendingArtifact = new Map;
    connecting = false;
    constructor(opts) {
      this.opts = opts;
    }
    get isConnected() {
      return this.port !== null;
    }
    get pendingCount() {
      return this.pending.size;
    }
    get pendingArtifactCount() {
      return this.pendingArtifact.size;
    }
    connect() {
      if (this.port || this.connecting)
        return;
      this.connecting = true;
      try {
        const port = this.opts.connectNative(this.opts.hostName);
        this.port = port;
        this.connecting = false;
        port.onMessage.addListener(this.onMessage);
        port.onDisconnect.addListener(this.onDisconnect);
        this.opts.log?.("native port v2 connected", { hostName: this.opts.hostName });
      } catch (e) {
        this.connecting = false;
        this.opts.log?.("native connect v2 failed", { error: String(e) });
        throw e;
      }
    }
    disconnect() {
      if (!this.port)
        return;
      const port = this.port;
      this.port = null;
      try {
        port.onMessage.removeListener(this.onMessage);
        port.onDisconnect.removeListener(this.onDisconnect);
        port.disconnect();
      } catch {}
      this.failPending("Native host disconnected");
    }
    send(request) {
      if (!this.port)
        this.connect();
      const port = this.port;
      if (!port)
        return Promise.resolve({ ok: false, requestId: request.requestId, error: { tag: "BrowserHostUnavailable", message: "Native host not connected", retryable: true }, elapsedMs: 0 });
      const startedAt = Date.now();
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          const entry = this.pending.get(request.requestId);
          if (!entry)
            return;
          this.pending.delete(request.requestId);
          const r = { ok: false, requestId: request.requestId, error: { tag: "BrowserTimeout", message: `request ${request.requestId} exceeded ${request.timeoutMs}ms`, retryable: true }, elapsedMs: Date.now() - startedAt };
          resolve(r);
          this.opts.onResponse?.(r);
        }, request.timeoutMs);
        this.pending.set(request.requestId, { request, timer, resolve });
        try {
          port.postMessage({ type: "request", request });
        } catch (e) {
          clearTimeout(timer);
          this.pending.delete(request.requestId);
          const r = { ok: false, requestId: request.requestId, error: { tag: "BrowserHostUnavailable", message: String(e), retryable: true }, elapsedMs: Date.now() - startedAt };
          resolve(r);
          this.opts.onResponse?.(r);
        }
      });
    }
    abort(requestId) {
      const entry = this.pending.get(requestId);
      if (!entry)
        return;
      clearTimeout(entry.timer);
      this.pending.delete(requestId);
      const r = { ok: false, requestId, error: { tag: "BrowserControlInterrupted", message: "Request aborted by caller", retryable: true }, elapsedMs: 0 };
      entry.resolve(r);
      this.opts.onResponse?.(r);
      try {
        this.port?.postMessage({ type: "abort", requestId });
      } catch {}
    }
    artifactRpc(request, timeoutMs = 30000) {
      if (!request?.id)
        return Promise.reject(new Error("visual artifact RPC requires an id"));
      if (!this.port)
        this.connect();
      const port = this.port;
      if (!port)
        return Promise.reject(new Error("Native host not connected"));
      if (this.pendingArtifact.has(request.id))
        return Promise.reject(new Error(`duplicate visual artifact RPC id ${request.id}`));
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          const entry = this.pendingArtifact.get(request.id);
          if (!entry)
            return;
          this.pendingArtifact.delete(request.id);
          resolve({ ok: false, id: request.id, error: { code: "VISUAL_TIMEOUT", message: `Visual artifact RPC ${request.id} timed out` } });
        }, Math.max(1, timeoutMs));
        this.pendingArtifact.set(request.id, { timer, resolve });
        try {
          port.postMessage({ type: "artifact_rpc", request });
        } catch (error) {
          clearTimeout(timer);
          this.pendingArtifact.delete(request.id);
          resolve({ ok: false, id: request.id, error: { code: "VISUAL_HOST_UNAVAILABLE", message: String(error) } });
        }
      });
    }
    respond(response) {
      try {
        this.port?.postMessage({ type: "response", response });
      } catch (e) {
        this.opts.log?.("native response send failed", { error: String(e), requestId: response.requestId });
      }
    }
    onMessage = (raw) => {
      const msg = raw;
      if (!msg || typeof msg !== "object")
        return;
      if (msg.type === "request" && msg.request) {
        this.opts.onRequest?.(msg.request);
      } else if (msg.type === "abort" && typeof msg.requestId === "string") {
        this.opts.onAbort?.(msg.requestId);
      } else if (msg.type === "response" && msg.response) {
        const response = msg.response;
        const entry = this.pending.get(response.requestId);
        if (!entry)
          return;
        clearTimeout(entry.timer);
        this.pending.delete(response.requestId);
        entry.resolve(response);
        this.opts.onResponse?.(response);
      } else if (msg.type === "artifact_rpc_result" && msg.response) {
        const response = msg.response;
        if (typeof response.id !== "string")
          return;
        const entry = this.pendingArtifact.get(response.id);
        if (!entry)
          return;
        clearTimeout(entry.timer);
        this.pendingArtifact.delete(response.id);
        entry.resolve(msg.response);
      } else if (msg.type === "pong" || msg.type === "hello_ack" || msg.type === "event_ack") {
        this.opts.log?.("native control", { type: msg.type });
      } else if (msg.type === "error") {
        const { requestId, code, message } = msg;
        if (requestId) {
          const entry = this.pending.get(requestId);
          if (entry) {
            clearTimeout(entry.timer);
            this.pending.delete(requestId);
            const r = { ok: false, requestId, error: { tag: code ?? "BrowserOperationFailed", message: message ?? "host error", retryable: true }, elapsedMs: 0 };
            entry.resolve(r);
            this.opts.onResponse?.(r);
          }
        }
        this.opts.log?.("native host error", { code, message, requestId });
      }
    };
    onDisconnect = () => {
      const err = this.port?.error ?? new Error("native port disconnected");
      this.opts.log?.("native port disconnected v2", { error: String(err) });
      const port = this.port;
      this.port = null;
      if (port) {
        try {
          port.onMessage.removeListener(this.onMessage);
          port.onDisconnect.removeListener(this.onDisconnect);
        } catch {}
      }
      this.failPending("Native host disconnected");
      this.opts.onDisconnect?.(err);
    };
    failPending(message) {
      for (const { timer, resolve, request } of this.pending.values()) {
        clearTimeout(timer);
        const response = {
          ok: false,
          requestId: request.requestId,
          error: { tag: "BrowserHostUnavailable", message, retryable: true },
          elapsedMs: 0
        };
        resolve(response);
        this.opts.onResponse?.(response);
      }
      this.pending.clear();
      for (const [id, { timer, resolve }] of this.pendingArtifact) {
        clearTimeout(timer);
        resolve({ ok: false, id, error: { code: "VISUAL_HOST_UNAVAILABLE", message } });
      }
      this.pendingArtifact.clear();
    }
  }

  // src/background/active-tab-icon.ts
  var ACTIVE_TAB_ICON_MESSAGE = "opencode:active-tab-icon";

  class ActiveTabIconController {
    tabs;
    log;
    activeByWindow = new Map;
    started = false;
    epoch = 0;
    constructor(tabs, log) {
      this.tabs = tabs;
      this.log = log;
    }
    async start() {
      if (this.started)
        return;
      this.started = true;
      this.tabs.onActivated.addListener(this.onActivated);
      this.tabs.onUpdated.addListener(this.onUpdated);
      this.tabs.onRemoved.addListener(this.onRemoved);
      const epoch = this.epoch;
      const active = await this.tabs.query({ active: true }).catch(() => []);
      if (!this.started || this.epoch !== epoch)
        return;
      for (const tab of active) {
        if (tab.id === undefined || tab.windowId === undefined)
          continue;
        this.setWindowActive(tab.windowId, tab.id);
      }
    }
    stop() {
      if (!this.started)
        return;
      this.started = false;
      this.epoch++;
      this.tabs.onActivated.removeListener(this.onActivated);
      this.tabs.onUpdated.removeListener(this.onUpdated);
      this.tabs.onRemoved.removeListener(this.onRemoved);
      for (const tabId of this.activeByWindow.values())
        this.send(tabId, false);
      this.activeByWindow.clear();
    }
    onActivated = ({ tabId, windowId }) => {
      this.epoch++;
      this.setWindowActive(windowId, tabId);
    };
    onUpdated = (tabId, changeInfo) => {
      if (changeInfo.status !== "complete")
        return;
      for (const activeId of this.activeByWindow.values()) {
        if (activeId !== tabId)
          continue;
        this.send(tabId, true);
        return;
      }
    };
    onRemoved = (tabId, { windowId }) => {
      if (this.activeByWindow.get(windowId) !== tabId)
        return;
      this.epoch++;
      this.activeByWindow.delete(windowId);
    };
    setWindowActive(windowId, tabId) {
      const previous = this.activeByWindow.get(windowId);
      if (previous === tabId) {
        this.send(tabId, true);
        return;
      }
      if (previous !== undefined)
        this.send(previous, false);
      this.activeByWindow.set(windowId, tabId);
      this.send(tabId, true);
    }
    send(tabId, active) {
      this.tabs.sendMessage(tabId, { type: ACTIVE_TAB_ICON_MESSAGE, active }).catch((error) => this.log?.("active-tab icon message skipped", { tabId, active, error: String(error) }));
    }
  }

  // src/background/tab-waits.ts
  function createTabWait(tabs, tabId, timeoutMs, matches) {
    let finish = () => {};
    const done = new Promise((resolve) => {
      let settled = false;
      const onUpdated = (updatedTabId, changeInfo, tab) => {
        if (updatedTabId === tabId && matches(changeInfo, tab))
          finish(tab);
      };
      const onRemoved = (removedTabId) => {
        if (removedTabId === tabId)
          finish(null);
      };
      const timer = setTimeout(() => finish(null), Math.max(1, timeoutMs));
      finish = (tab) => {
        if (settled)
          return;
        settled = true;
        clearTimeout(timer);
        tabs.onUpdated.removeListener(onUpdated);
        tabs.onRemoved.removeListener(onRemoved);
        resolve(tab);
      };
      tabs.onUpdated.addListener(onUpdated);
      tabs.onRemoved.addListener(onRemoved);
    });
    return { done, finish };
  }
  async function waitForTabComplete(tabs, tabId, timeoutMs) {
    const wait = createTabWait(tabs, tabId, timeoutMs, (changeInfo, tab) => changeInfo.status === "complete" || tab.status === "complete");
    const current = await tabs.get(tabId).catch(() => null);
    if (!current || current.status === "complete")
      wait.finish(current);
    await wait.done;
  }
  async function waitForUrl(tabs, tabId, pattern, timeoutMs) {
    const wait = createTabWait(tabs, tabId, timeoutMs, (changeInfo, tab) => (changeInfo.url ?? tab.url ?? "").includes(pattern));
    const current = await tabs.get(tabId).catch(() => null);
    if (!current || current.url?.includes(pattern))
      wait.finish(current);
    return wait.done;
  }

  // src/background/dispatch-policy.ts
  var ALWAYS_DEBUGGER_OPERATIONS = new Set([
    "snapshot",
    "screenshot",
    "click",
    "type",
    "press",
    "scroll",
    "evaluate",
    "query",
    "react_inspect",
    "profiler_start",
    "profiler_stop",
    "resize",
    "set_appearance",
    "recording_start"
  ]);
  var VISUAL_OPERATIONS = new Set(["visual_capture", "visual_diff", "visual_record"]);
  var PAGE_CONTENT_OPERATIONS = new Set([
    "snapshot",
    "screenshot",
    "click",
    "type",
    "press",
    "scroll",
    "evaluate",
    "query",
    "react_inspect",
    "profiler_start",
    "profiler_stop",
    "webmcp_list",
    "webmcp_call",
    "observe",
    "recording_start",
    "visual_capture",
    "visual_diff",
    "visual_record",
    "highlight",
    "annotate"
  ]);
  function isPageContentOperation(name, input) {
    if (PAGE_CONTENT_OPERATIONS.has(name))
      return true;
    if (name === "wait_for") {
      if (!input || typeof input !== "object")
        return false;
      const wait = input;
      return !!wait.target || wait.condition?.type !== "url";
    }
    return false;
  }
  var needsLiveElementResolution = (value) => {
    if (!value || typeof value !== "object")
      return false;
    const target = value;
    if (typeof target.ref === "string" && typeof target.snapshotVersion === "number")
      return true;
    if (typeof target.x === "number" && typeof target.y === "number")
      return false;
    return typeof target.type === "string";
  };
  function operationNeedsDebugger(name, input) {
    if (ALWAYS_DEBUGGER_OPERATIONS.has(name))
      return true;
    if (name === "observe")
      return !!input && typeof input === "object" && input.action === "start";
    if (name === "wait_for") {
      if (!input || typeof input !== "object")
        return false;
      const wait = input;
      return !!wait.target || wait.condition?.type !== "url";
    }
    if (!input || typeof input !== "object")
      return false;
    if (name === "highlight")
      return needsLiveElementResolution(input.target);
    if (name === "annotate") {
      const targets = input.targets;
      return Array.isArray(targets) && targets.some((item) => needsLiveElementResolution(item.target));
    }
    if (!VISUAL_OPERATIONS.has(name))
      return false;
    const target = input.target;
    return !!target && typeof target === "object" && target.kind === "element";
  }

  // ../../packages/desktop/src/main/browser/contracts.ts
  var MAX_VISIBLE_TEXT_LENGTH = 20000;
  var MAX_INTERACTIVE_ELEMENTS = 200;
  var RECORDING_FRAME_INTERVAL_MS = Math.ceil(1000 / 12);
  var RECORDING_DEFAULT_MAX_BYTES = 25 * 1024 * 1024;
  var PROFILER_MAX_COMPONENTS = 100;
  var PROFILER_MAX_FIBERS_PER_COMMIT = 2000;
  var PROFILER_MAX_COMMITS = 200;
  var PROFILER_MAX_PROPS = 5;
  // ../../packages/desktop/src/main/browser/scripts-resolve.ts
  function synthesizeSelectorScript() {
    return String.raw`
    (function synthesizeSelector(el) {
      const escape = (v) => CSS.escape(String(v));
      if (el.dataset && el.dataset.testid) return { selector: '[data-testid="' + escape(el.dataset.testid) + '"]', kind: 'testid', confidence: 'high' };
      if (el.id) return { selector: '#' + escape(el.id), kind: 'id', confidence: 'high' };
      const label = el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('data-label'));
      if (label) return { selector: '[aria-label="' + escape(label) + '"]', kind: 'aria', confidence: 'high' };
      const role = el.getAttribute && el.getAttribute('role');
      const name = (el.getAttribute && el.getAttribute('aria-label')) || (el.textContent || '').trim().slice(0, 80);
      if (role && name) return { selector: '[role="' + escape(role) + '"][aria-label="' + escape(name) + '"]', kind: 'role-name', confidence: 'med' };
      let chain = [];
      let node = el;
      for (let depth = 0; node && node.nodeType === 1 && depth < 5; depth++) {
        let part = node.tagName.toLowerCase();
        const parent = node.parentElement;
        if (parent) {
          const same = Array.prototype.filter.call(parent.children, (c) => c.tagName === node.tagName);
          if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
        }
        chain.unshift(part);
        node = parent;
      }
      return { selector: chain.join(' > '), kind: 'structural', confidence: 'low' };
    })
  `;
  }
  function visibleFilterSource(includeHidden) {
    if (includeHidden)
      return "";
    return `if (!(el.offsetWidth || el.offsetHeight || el.getClientRects().length)) { const cs = window.getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') return null; }`;
  }
  function locateWithinRootExpression(locator, filter = "") {
    const value = JSON.stringify(locator.value);
    switch (locator.type) {
      case "css":
        return `function() {
        let matches;
        try { matches = document.querySelectorAll(${value}); } catch (e) { throw new Error('Invalid css selector: ' + e.message); }
        if (matches.length > 1) throw new Error('Ambiguous explicit css locator');
        const el = matches[0];
        if (!el) return null;
        ${filter}
        return el;
      }`;
      case "testid":
        return `function() {
        const matches = document.querySelectorAll('[data-testid="' + CSS.escape(${value}) + '"]');
        if (matches.length > 1) throw new Error('Ambiguous explicit testid locator');
        const el = matches[0];
        if (!el) return null;
        ${filter}
        return el;
      }`;
      case "xpath":
        return `function() {
        let el = null;
        try {
          const res = document.evaluate(${value}, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
          if (res.snapshotLength > 1) throw new Error('Ambiguous explicit xpath locator');
          el = res.snapshotItem(0);
        } catch (e) { throw new Error('Invalid xpath: ' + e.message); }
        if (!el || el.nodeType !== 1) return null;
        ${filter}
        return el;
      }`;
      case "placeholder":
        return `function() {
        const matches = Array.prototype.filter.call(document.querySelectorAll('input,textarea'), (n) => (n.getAttribute('placeholder') || '') === ${value});
        if (matches.length > 1) throw new Error('Ambiguous explicit placeholder locator');
        const el = matches[0];
        if (!el) return null;
        ${filter}
        return el;
      }`;
      case "label":
        return `function() {
        let el = null;
        const labels = Array.prototype.filter.call(document.querySelectorAll('label'), (n) => (n.textContent || '').trim() === ${value});
        if (labels.length > 1) throw new Error('Ambiguous explicit label locator');
        const label = labels[0];
        if (label) {
          if (label.htmlFor) el = document.getElementById(label.htmlFor);
          if (!el) el = label.querySelector('input,textarea,select,button');
        }
        if (!el) {
          const associated = Array.prototype.filter.call(document.querySelectorAll('input,textarea,select'), (n) => {
            const id = n.id;
            if (!id) return false;
            const l = document.querySelector('label[for="' + CSS.escape(id) + '"]');
            return l !== null && (l.textContent || '').trim() === ${value};
          });
          if (associated.length > 1) throw new Error('Ambiguous explicit label locator');
          el = associated[0];
        }
        if (!el) return null;
        ${filter}
        return el;
      }`;
      case "text":
        return `function() {
        const exact = ${JSON.stringify(locator.exact ?? false)};
        const matches = Array.prototype.filter.call(document.querySelectorAll('a[href],button,input,textarea,select,[role],[tabindex]'), (n) => {
          const text = (n.innerText || n.textContent || (n.value != null ? String(n.value) : '') || '').trim();
          if (exact) return text === ${value};
          return text.includes(${value});
        });
        if (matches.length > 1) throw new Error('Ambiguous explicit text locator');
        const el = matches[0];
        if (!el) return null;
        ${filter}
        return el;
      }`;
      case "role":
      case "name":
        return `function() {
        const exact = ${JSON.stringify(locator.exact ?? false)};
        const wantedRole = ${locator.type === "role" ? value : "null"};
        const wantedName = ${locator.type === "name" ? value : "null"};
        const q = ${locator.type === "role" ? `'[role],a[href],button,input,textarea,select'` : `'a[href],button,input,textarea,select,[role]'`};
        const matches = Array.prototype.filter.call(document.querySelectorAll(q), (n) => {
          const role = n.getAttribute ? (n.getAttribute('role') || (n.tagName === 'A' && n.href ? 'link' : n.tagName === 'BUTTON' ? 'button' : null)) : null;
          const name = (n.getAttribute && (n.getAttribute('aria-label') || n.getAttribute('data-label'))) || (n.innerText || n.textContent || (n.value != null ? String(n.value) : '') || '').trim();
          if (wantedRole && role !== wantedRole) return false;
          if (wantedName != null && name != null) {
            if (exact) return name === wantedName;
            return name.includes(wantedName);
          }
          return wantedName == null;
        });
        if (matches.length > 1) throw new Error('Ambiguous explicit role/name locator');
        const el = matches[0];
        if (!el) return null;
        ${filter}
        return el;
      }`;
    }
  }
  function findLocatorExpression(locator, filter = "") {
    const locate = locateWithinRootExpression(locator, filter);
    const scope = locator.scope;
    if (!scope)
      return locate;
    const frame = scope.frame;
    const shadows = scope.shadowHosts ?? [];
    if (frame !== undefined && (typeof frame !== "string" || frame.length < 1 || frame.length > 512) || !Array.isArray(shadows) || shadows.length > 4 || shadows.some((selector) => typeof selector !== "string" || selector.length < 1 || selector.length > 512))
      throw new Error("Browser locator scope exceeds bounded frame/shadow selectors");
    if (shadows.length > 0 && locator.type === "xpath")
      throw new Error("XPath in a shadow root is not supported; use a CSS/testid locator instead");
    return `function() {
    const scopedDocument = (() => {
      let root = globalThis.document;
      ${frame ? `
      const frames = root.querySelectorAll(${JSON.stringify(frame)});
      if (frames.length !== 1 || frames[0].tagName !== "IFRAME")
        throw new Error("Scoped frame locator is missing or ambiguous");
      root = frames[0].contentDocument;
      if (!root) throw new Error("Cross-origin or unavailable iframe is not authorized for DOM targeting");
      ` : ""}
      ${shadows.map((selector) => `
      const hosts = root.querySelectorAll(${JSON.stringify(selector)});
      if (hosts.length !== 1) throw new Error("Scoped shadow host is missing or ambiguous");
      root = hosts[0].shadowRoot;
      if (!root) throw new Error("Closed or unavailable shadow root is not accessible");
      `).join(`
`)}
      return root;
    })();
    return (function(document) { return (${locate})(); })(scopedDocument);
  }`;
  }
  function findCoordsExpression(x, y) {
    return `function() {
    const el = document.elementFromPoint(${Math.round(x)}, ${Math.round(y)});
    return el ? (el.closest('a[href],button,input,textarea,select,[role],[tabindex]') || el) : null;
  }`;
  }
  function resolveElementScript(target, includeHidden = false) {
    const find = "value" in target ? findLocatorExpression(target, visibleFilterSource(includeHidden)) : findCoordsExpression(target.x, target.y);
    return `(() => {
    const find = ${find};
    let el;
    try { el = find(); } catch (e) { return { error: e.message }; }
    if (!el) return null;
    const local = el.getBoundingClientRect();
    const rect = { x: local.x, y: local.y, width: local.width, height: local.height };
    let ownerDocument = el.ownerDocument;
    let frameDepth = 0;
    while (ownerDocument !== document && frameDepth++ < 4) {
      const frame = ownerDocument.defaultView?.frameElement;
      if (!frame || frame.tagName !== "IFRAME")
        return { error: "Frame document is no longer attached or same-origin" };
      const outer = frame.getBoundingClientRect();
      const width = frame.offsetWidth, height = frame.offsetHeight;
      if (!(width > 0 && height > 0))
        return { error: "Frame geometry is not actionable" };
      const style = frame.ownerDocument.defaultView.getComputedStyle(frame);
      const transform = style.transform;
      if (transform && transform !== "none") {
        const m = new DOMMatrixReadOnly(transform);
        if (Math.abs(m.b) > 1e-6 || Math.abs(m.c) > 1e-6 || !m.is2D)
          return { error: "Rotated or skewed iframe is not actionable" };
      }
      const scaleX = outer.width / width, scaleY = outer.height / height;
      if (!(Number.isFinite(scaleX) && Number.isFinite(scaleY) && scaleX > 0 && scaleY > 0))
        return { error: "Unsupported iframe coordinate transform" };
      rect.x = outer.x + (rect.x + frame.clientLeft) * scaleX;
      rect.y = outer.y + (rect.y + frame.clientTop) * scaleY;
      rect.width *= scaleX;
      rect.height *= scaleY;
      ownerDocument = frame.ownerDocument;
    }
    if (ownerDocument !== document) return { error: "Exceeded maximum same-origin iframe depth" };
    const cs = el.ownerDocument.defaultView.getComputedStyle(el);
    const visible = !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length) && cs.display !== 'none' && cs.visibility !== 'hidden';
    const tagName = el.tagName.toLowerCase();
    const role = el.getAttribute ? (el.getAttribute('role') || (tagName === 'a' && el.href ? 'link' : tagName === 'button' ? 'button' : tagName === 'input' || tagName === 'textarea' || tagName === 'select' ? tagName : null)) : null;
    const name = (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('data-label'))) || (el.innerText || el.textContent || (el.value != null ? String(el.value) : '') || '').trim().slice(0, 200) || null;
    const synth = ${synthesizeSelectorScript()}(el);
    const state = {
      visible: visible || ${includeHidden ? "true" : "false"},
      enabled: !el.disabled,
      checked: (el.type === 'checkbox' || el.type === 'radio') ? !!el.checked : false,
      focused: el.ownerDocument.activeElement === el,
      readonly: !!el.readOnly || el.getAttribute('aria-readonly') === 'true',
    };
    return {
      selector: { kind: synth.kind, value: synth.selector, confidence: synth.confidence },
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      center: { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) },
      role: role || null,
      name: name || null,
      tagName,
      state,
      display: cs.display,
      position: cs.position,
      zIndex: Number(cs.zIndex) || null,
      text: ((el.innerText || el.textContent || '') || '').trim().slice(0, 200) || null,
    };
  })()`;
  }
  function interactiveElementsScanScript(includeHidden = false) {
    return `(() => {
    // Bounded TreeWalker avoids materializing an arbitrarily large NodeList.
    // A page can contain millions of nodes; never let a snapshot build an
    // unbounded collection simply because only 200 results are returned.
    const maxScanned = 20000;
    const interactive = 'a[href],button,input,textarea,select,[role],[tabindex]';
    const key = '__openfork_snapshot_identity_v1';
    let identities = window[key];
    if (!identities || identities.document !== document || !(identities.map instanceof WeakMap)) {
      identities = { document, map: new WeakMap(), sequence: 0 };
      Object.defineProperty(window, key, { configurable: true, value: identities });
    }
    const identityFor = (el) => {
      let identity = identities.map.get(el);
      if (!identity) {
        identity = 'n' + (++identities.sequence);
        identities.map.set(el, identity);
      }
      return identity;
    };
    const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_ELEMENT);
    let node = walker.currentNode;
    const elements = [];
    let count = 0;
    let scanned = 0;
    while (node && scanned < maxScanned) {
      const el = node;
      node = walker.nextNode();
      scanned++;
      if (!el.matches(interactive)) continue;
      const rect = el.getBoundingClientRect();
       if (!${includeHidden} && rect.width === 0 && rect.height === 0) continue;
       const cs = window.getComputedStyle(el);
       const visible = rect.width > 0 && rect.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden';
       if (!${includeHidden} && !visible) continue;
      count++;
      if (elements.length >= ${MAX_INTERACTIVE_ELEMENTS}) continue;
      const synth = ${synthesizeSelectorScript()}(el);
      const tagName = el.tagName.toLowerCase();
      const role = el.getAttribute ? (el.getAttribute('role') || (tagName === 'a' && el.href ? 'link' : tagName === 'button' ? 'button' : tagName === 'input' || tagName === 'textarea' || tagName === 'select' ? tagName : null)) : null;
      const name = (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('data-label'))) || (el.innerText || el.textContent || (el.value != null ? String(el.value) : '') || '').trim().slice(0, 120) || null;
      const state = {
         visible,
        enabled: !el.disabled,
        checked: (el.type === 'checkbox' || el.type === 'radio') ? !!el.checked : false,
        focused: document.activeElement === el,
        readonly: !!el.readOnly || el.getAttribute('aria-readonly') === 'true',
      };
      elements.push({
        ref: 'e' + (elements.length + 1),
        identity: identityFor(el),
        role: role || 'generic',
        name: name || '',
        selector: { kind: synth.kind, value: synth.selector, confidence: synth.confidence },
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
        center: { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) },
        state,
        locator: synth.kind === 'testid' ? { type: 'testid', value: el.dataset.testid } : synth.kind === 'id' ? { type: 'css', value: synth.selector } : synth.kind === 'aria' ? { type: 'css', value: synth.selector } : undefined,
        display: cs.display,
        position: cs.position,
        zIndex: Number(cs.zIndex) || null,
      });
    }
    const text = (document.body && document.body.innerText ? document.body.innerText : '').slice(0, ${MAX_VISIBLE_TEXT_LENGTH});
    return {
      elements,
      text,
       truncated: !!node || count > ${MAX_INTERACTIVE_ELEMENTS} || (document.body && document.body.innerText ? document.body.innerText.length > ${MAX_VISIBLE_TEXT_LENGTH} : false),
      count,
      viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio, scrollX: window.scrollX, scrollY: window.scrollY },
      title: document.title,
      readyState: document.readyState,
      url: location.href,
    };
  })()`;
  }
  function queryElementsScript(locator, maxResults) {
    const value = JSON.stringify(locator.value);
    const exact = JSON.stringify(locator.exact ?? false);
    const outputLimit = Number.isSafeInteger(maxResults) ? Math.max(1, Math.min(maxResults, 100)) : 50;
    const scope = locator.scope;
    const frame = scope?.frame;
    const shadows = scope?.shadowHosts ?? [];
    if (frame !== undefined && (typeof frame !== "string" || frame.length < 1 || frame.length > 512) || !Array.isArray(shadows) || shadows.length > 4 || shadows.some((selector) => typeof selector !== "string" || selector.length < 1 || selector.length > 512))
      throw new Error("Browser query scope exceeds bounded frame/shadow selectors");
    if (shadows.length > 0 && locator.type === "xpath")
      throw new Error("XPath in a shadow root is not supported");
    const scopeSource = `
    let document = globalThis.document;
    let frame = null;
    ${frame ? `
      const frames = document.querySelectorAll(${JSON.stringify(frame)});
      if (frames.length !== 1 || frames[0].tagName !== "IFRAME")
        throw new Error("Scoped frame locator is missing or ambiguous");
      frame = frames[0];
      document = frame.contentDocument;
      if (!document) throw new Error("Cross-origin or unavailable iframe is not authorized");
    ` : ""}
    ${shadows.map((selector) => `
      const hosts = document.querySelectorAll(${JSON.stringify(selector)});
      if (hosts.length !== 1) throw new Error("Scoped shadow host is missing or ambiguous");
      document = hosts[0].shadowRoot;
      if (!document) throw new Error("Closed or unavailable shadow root");
    `).join(`
`)}
  `;
    const candidateExpr = locator.type === "xpath" ? `(() => { let result; try {
          result = document.evaluate(${value}, document, null, XPathResult.ORDERED_NODE_ITERATOR_TYPE, null);
        } catch (e) { throw new Error('Invalid xpath: ' + e.message); }
        return { next: () => result.iterateNext(), truncated: () => false }; })()` : `(() => {
          const walker = (document.ownerDocument || document).createTreeWalker(
            document.documentElement || document, NodeFilter.SHOW_ELEMENT);
          const selector = ${locator.type === "css" ? value : "'a[href],button,input,textarea,select,[role],[tabindex]'"};
          // Validate CSS syntax before traversal, including a document with no matches.
          // querySelector validates CSS on both Document and ShadowRoot;
          // ShadowRoot has no documentElement.
          document.querySelector(selector);
          let current = walker.currentNode.nodeType === 1 ? walker.currentNode : walker.nextNode(), scanned = 0;
          return {
            next: () => {
              while (current && scanned < 20000) {
                const el = current;
                current = walker.nextNode();
                scanned++;
                if (el.matches(selector)) return el;
              }
              return null;
            },
            truncated: () => !!current && scanned >= 20000,
          };
        })()`;
    const matchExpr = (el) => {
      switch (locator.type) {
        case "css":
        case "xpath":
          return "true";
        case "testid":
          return `(${el}.dataset && ${el}.dataset.testid === ${value})`;
        case "placeholder":
          return `(${el}.getAttribute && ${el}.getAttribute('placeholder') === ${value})`;
        case "text": {
          const textOf = `(${el}.innerText || ${el}.textContent || (${el}.value != null ? String(${el}.value) : '') || '').trim()`;
          return `((${textOf}) ${exact ? "===" : ".includes("} ${exact ? value : value + ")"})`;
        }
        case "role": {
          const roleOf = `(${el}.getAttribute ? (${el}.getAttribute('role') || (${el}.tagName === 'A' && ${el}.href ? 'link' : ${el}.tagName === 'BUTTON' ? 'button' : null)) : null)`;
          return `((${roleOf}) === ${value})`;
        }
        case "name": {
          const nameOf = `((${el}.getAttribute && (${el}.getAttribute('aria-label') || ${el}.getAttribute('data-label'))) || (${el}.innerText || ${el}.textContent || '') || '').trim()`;
          return `((${nameOf}) ${exact ? "===" : ".includes("} ${exact ? value : value + ")"})`;
        }
        case "label": {
          return `(() => { const id = ${el}.id; if (!id) return false; const l = document.querySelector('label[for="' + CSS.escape(id) + '"]'); return !!l && ((l.textContent || '').trim() === ${value}); })()`;
        }
      }
    };
    return `(() => {
    ${scopeSource}
    const nodes = ${candidateExpr};
    const out = [];
    let count = 0;
    let iterated = 0;
    while (iterated < 20000) {
      const el = nodes.next();
      if (!el) break;
      iterated++;
      if (!el || el.nodeType !== 1) continue;
      let match = false;
      try { match = ${matchExpr("el")}; } catch (e) { match = false; }
      if (!match) continue;
      count++;
      if (out.length >= ${outputLimit}) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      const cs = el.ownerDocument.defaultView.getComputedStyle(el);
      let topRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      if (frame) {
        const outer = frame.getBoundingClientRect();
        if (!(frame.offsetWidth > 0 && frame.offsetHeight > 0))
          throw new Error("Scoped frame geometry is not actionable");
        const transform = frame.ownerDocument.defaultView.getComputedStyle(frame).transform;
        if (transform && transform !== "none") {
          const matrix = new DOMMatrixReadOnly(transform);
          if (!matrix.is2D || Math.abs(matrix.b) > 1e-6 || Math.abs(matrix.c) > 1e-6)
            throw new Error("Rotated or skewed iframe is not supported for query coordinates");
        }
        const scaleX = outer.width / frame.offsetWidth, scaleY = outer.height / frame.offsetHeight;
        if (!(scaleX > 0 && scaleY > 0)) throw new Error("Invalid iframe coordinate transform");
        topRect = {
          x: outer.x + (rect.x + frame.clientLeft) * scaleX,
          y: outer.y + (rect.y + frame.clientTop) * scaleY,
          width: rect.width * scaleX,
          height: rect.height * scaleY,
        };
      }
      const synth = ${synthesizeSelectorScript()}(el);
      const tagName = el.tagName.toLowerCase();
      const role = el.getAttribute ? (el.getAttribute('role') || (tagName === 'a' && el.href ? 'link' : null)) : null;
      const visible = !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length) && cs.display !== 'none' && cs.visibility !== 'hidden';
      out.push({
        role: role || undefined,
        name: (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('data-label'))) || undefined,
        selector: { kind: synth.kind, value: synth.selector, confidence: synth.confidence },
        ${scope ? `scope: ${JSON.stringify(scope)},` : ""}
        rect: { x: Math.round(topRect.x), y: Math.round(topRect.y), width: Math.round(topRect.width), height: Math.round(topRect.height) },
        center: { x: Math.round(topRect.x + topRect.width / 2), y: Math.round(topRect.y + topRect.height / 2) },
        visibility: visible ? 'visible' : 'hidden',
        display: cs.display,
        position: ['static', 'relative', 'absolute', 'fixed', 'sticky'].includes(cs.position) ? cs.position : 'static',
        text: ((el.innerText || el.textContent || '') || '').trim().slice(0, 200) || undefined,
      });
    }
    return { matches: out, count, truncated: count > ${outputLimit} || iterated >= 20000 || nodes.truncated() };
  })()`;
  }
  function reactInspectScript(resolveExpr) {
    return `(() => {
    const find = ${resolveExpr};
    let el;
    try { el = find(); } catch (e) { return { error: e.message }; }
    if (!el) return null;

    const MAX_DEPTH = 3;
    const safe = (value, depth) => {
      if (depth > MAX_DEPTH) return '[Truncated]';
      if (value === null || value === undefined) return value === undefined ? null : value;
      if (typeof value === 'function') return '[Function ' + (value.name || 'anonymous') + ']';
      if (typeof value === 'string') return value.length > 500 ? value.slice(0, 500) + '…' : value;
      if (typeof value === 'number' || typeof value === 'boolean') return value;
      if (typeof Element !== 'undefined' && value instanceof Element) return '[Element <' + value.tagName.toLowerCase() + '>]';
      if (Array.isArray(value)) return value.slice(0, 20).map((v) => safe(v, depth + 1));
      if (typeof value === 'object') {
        const out = {};
        let count = 0;
        for (const key in value) {
          if (key === 'children' || key.charAt(0) === '_') continue;
          if (count++ >= 20) { out['…'] = 'truncated'; break; }
          try { out[key] = safe(value[key], depth + 1); } catch { out[key] = '[Unserializable]'; }
        }
        return out;
      }
      return String(value);
    };

    const fiberKey = Object.keys(el).find((k) => k.indexOf('__reactFiber$') === 0 || k.indexOf('__reactInternalInstance$') === 0);
    if (!fiberKey) return { hasReact: false, ancestors: [] };

    const componentNameOfType = (type) => {
      if (typeof type === 'string') return null;
      if (typeof type === 'function') return type.displayName || type.name || null;
      if (type && typeof type === 'object') return type.displayName || type.name || (type.render && (type.render.displayName || type.render.name)) || null;
      return null;
    };

    const sourceOf = (fiber) => {
      const s = fiber._debugSource;
      if (!s) return undefined;
      return { file: s.fileName, line: s.lineNumber, column: s.columnNumber };
    };

    const readHooks = (fiber) => {
      const hooks = [];
      let hook = fiber.memoizedState;
      let guard = 0;
      while (hook && guard++ < 25 && hooks.length < 15) {
        if ('memoizedState' in hook) hooks.push(safe(hook.memoizedState, 0));
        hook = hook.next;
      }
      return hooks;
    };

    let fiber = el[fiberKey];
    let component;
    const ancestors = [];
    let guard = 0;
    while (fiber && guard++ < 60) {
      const name = componentNameOfType(fiber.type);
      if (name) {
        const entry = { name, source: sourceOf(fiber) };
        if (!component) {
          component = { name, source: entry.source, props: fiber.memoizedProps ? safe(fiber.memoizedProps, 0) : undefined, hooks: fiber.memoizedState ? readHooks(fiber) : undefined };
        } else if (ancestors.length < 12) {
          ancestors.push(entry);
        }
      }
      fiber = fiber.return;
    }

    return { hasReact: true, component, ancestors };
  })()`;
  }

  // ../../packages/desktop/src/main/browser/scripts-profiler.ts
  var PROFILER_STATE_KEY = "__opencode_browser_profiler__";
  function reactDevtoolsStatusScript() {
    return `(() => {
    const hook = window.__REACT_DEVTOOLS_GLOBAL_HOOK__;
    const renderers = hook && hook.renderers;
    const rendererCount = renderers && typeof renderers.size === 'number' ? renderers.size : 0;
    const listenerApi = !!hook && typeof hook.on === 'function' && typeof hook.off === 'function';
    return {
      hookPresent: !!hook,
      supportsFiber: !!hook && hook.supportsFiber === true,
      rendererCount,
      listenerApi,
      connected: !!hook && hook.supportsFiber === true && rendererCount > 0 && listenerApi,
    };
  })()`;
  }
  function profilerStartScript(component) {
    const target = component ? JSON.stringify(component) : "null";
    return `(() => {
    const hook = window.__REACT_DEVTOOLS_GLOBAL_HOOK__;
    if (!hook || !hook.supportsFiber) return { noDevtools: true };
    if (!hook.renderers || typeof hook.renderers.size !== 'number' || hook.renderers.size === 0 || typeof hook.on !== 'function' || typeof hook.off !== 'function') return { noDevtools: true };
    if (window[${JSON.stringify(PROFILER_STATE_KEY)}]) return { already: true };
    const state = {
      commits: [],
      startedAt: performance.now(),
      renderCounts: new Map(),
      component: ${target},
      truncated: false,
    };
    const walk = (root) => {
      let visited = 0;
      const stack = [root];
      while (stack.length > 0 && visited < ${PROFILER_MAX_FIBERS_PER_COMMIT}) {
        const fiber = stack.pop();
        if (!fiber) continue;
        visited++;
        const type = fiber.elementType || fiber.type;
        let name = null;
        if (typeof type === 'function') name = type.displayName || type.name || null;
        else if (typeof type === 'string') name = type;
        else if (type && typeof type === 'object' && typeof type.render === 'function') name = type.displayName || null;
        if (name) {
          const count = state.renderCounts.get(name) || 0;
          // alternate !== null means the fiber re-rendered in this commit
          state.renderCounts.set(name, count + (fiber.alternate ? 1 : 0));
        }
        if (fiber.child) stack.push(fiber.child);
        if (fiber.sibling) stack.push(fiber.sibling);
      }
      if (visited >= ${PROFILER_MAX_FIBERS_PER_COMMIT}) state.truncated = true;
    };
    state.onCommit = (rendererIDOrEvent, rootArg) => {
      if (state.commits.length >= ${PROFILER_MAX_COMMITS}) { state.truncated = true; return; }
      // React DevTools versions have emitted either positional arguments or a
      // single event payload through the hook event bus. Normalize both forms.
      const root = rootArg || rendererIDOrEvent?.root || rendererIDOrEvent?.fiberRoot || rendererIDOrEvent;
      if (!root || !root.current) return;
      state.commits.push({ at: performance.now(), root });
      try { walk(root.current); } catch (e) { /* fiber walk is best-effort */ }
    };
    hook.on('commitFiberRoot', state.onCommit);
    state.unsubscribe = () => hook.off('commitFiberRoot', state.onCommit);
    window[${JSON.stringify(PROFILER_STATE_KEY)}] = state;
    return { started: true };
  })()`;
  }
  function profilerStopScript() {
    return `(() => {
    const state = window[${JSON.stringify(PROFILER_STATE_KEY)}];
    if (!state) return { noReact: true };
    state.unsubscribe();
    delete window[${JSON.stringify(PROFILER_STATE_KEY)}];
    const windowMs = Math.max(0, performance.now() - state.startedAt);
    const sorted = Array.from(state.renderCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, ${PROFILER_MAX_COMPONENTS});
    const topRenders = sorted.map(([name, count]) => ({ name, count }));
    let propsDiff = null;
    if (state.component) {
      const wanted = state.component;
      const lastCommit = state.commits[state.commits.length - 1];
      if (lastCommit && lastCommit.root) {
        const stack = [lastCommit.root.current];
        let visited = 0;
        while (stack.length > 0 && visited < ${PROFILER_MAX_FIBERS_PER_COMMIT}) {
          const fiber = stack.pop();
          if (!fiber) continue;
          visited++;
          const type = fiber.elementType || fiber.type;
          let name = null;
          if (typeof type === 'function') name = type.displayName || type.name || null;
          if (name === wanted && fiber.memoizedProps && fiber.alternate && fiber.alternate.memoizedProps) {
            const keys = Object.keys(fiber.alternate.memoizedProps);
            const props = [];
            for (const key of keys) {
              if (props.length >= ${PROFILER_MAX_PROPS}) break;
              const before = fiber.alternate.memoizedProps[key];
              const after = fiber.memoizedProps[key];
              if (before !== after) {
                props.push({ key, before: before === undefined ? null : before, after: after === undefined ? null : after });
              }
            }
            if (props.length > 0) propsDiff = { component: wanted, props };
            break;
          }
          if (fiber.child) stack.push(fiber.child);
          if (fiber.sibling) stack.push(fiber.sibling);
        }
      }
    }
    const truncate = (v) => {
      const s = JSON.stringify(v);
      if (!s) return v;
      return s.length > 400 ? s.slice(0, 400) : v;
    };
    return {
      commits: state.commits.length,
      windowMs: Math.round(windowMs),
      topRenders,
      propsDiff: propsDiff ? { component: propsDiff.component, props: propsDiff.props.map((p) => ({ key: p.key, before: truncate(p.before), after: truncate(p.after) })) } : undefined,
      truncated: state.truncated,
    };
  })()`;
  }
  function reactPresentScript() {
    return `(() => {
    const hook = window.__REACT_DEVTOOLS_GLOBAL_HOOK__;
    if (hook && hook.supportsFiber && hook.renderers && hook.renderers.size > 0) return true;
    // Fall back to a fiber-root DOM scan (React attaches __reactFiber$* to roots).
    const keys = Object.keys(window);
    if (keys.some((k) => k.startsWith('__reactContainer$') || k.startsWith('__REACT_DEVTOOLS'))) return true;
    if (document.body) {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
      let node = walker.nextNode();
      let found = false;
      let scanned = 0;
      while (node && scanned < 500) {
        scanned++;
        for (const key of Object.keys(node)) {
          if (key.startsWith('__reactFiber$') || key.startsWith('__reactInternalInstance$')) { found = true; break; }
        }
        if (found) break;
        node = walker.nextNode();
      }
      return found;
    }
    return false;
  })()`;
  }

  // src/background/snapshot-refs.ts
  var KEY_PREFIX = "opencode:snapshot-refs:";

  class SnapshotRefRegistry {
    storage;
    now;
    cache = new Map;
    epochs = new Map;
    invalidated = new Set;
    writes = new Map;
    sequence = 0;
    constructor(storage, now = Date.now) {
      this.storage = storage;
      this.now = now;
    }
    async replace(tabId, elements, documentId) {
      if (typeof documentId !== "string" || !documentId)
        throw new Error("Snapshot requires an actual CDP document identity");
      const epoch = this.epochs.get(tabId) ?? 0;
      const previous = await this.get(tabId);
      if ((this.epochs.get(tabId) ?? 0) !== epoch)
        throw new Error("Snapshot invalidated during capture");
      const candidate = this.now() * 1000 + this.sequence++ % 1000;
      const version = Math.max(candidate, (previous?.version ?? 0) + 1);
      const refs = {};
      for (const element of elements) {
        if (typeof element.ref !== "string" || !element.ref)
          continue;
        const x = Number(element.center?.x);
        const y = Number(element.center?.y);
        const selector = element.selector?.value;
        const identity = element.identity;
        if (!Number.isFinite(x) || !Number.isFinite(y) || typeof selector !== "string" || !selector || typeof identity !== "string" || !identity)
          continue;
        refs[element.ref] = {
          x: Math.round(x),
          y: Math.round(y),
          selector,
          identity,
          ...isLocator(element.locator) ? { locator: element.locator } : {}
        };
      }
      const state = { version, documentId, refs };
      this.cache.set(tabId, state);
      try {
        await this.queue(tabId, async () => {
          if ((this.epochs.get(tabId) ?? 0) !== epoch)
            return;
          await this.storage?.set({ [key(tabId)]: state });
        });
      } catch (error) {
        if (this.cache.get(tabId) === state)
          this.cache.delete(tabId);
        this.invalidated.add(tabId);
        throw error;
      }
      if ((this.epochs.get(tabId) ?? 0) !== epoch)
        throw new Error("Snapshot invalidated during capture");
      this.invalidated.delete(tabId);
      return state;
    }
    async get(tabId) {
      if (this.invalidated.has(tabId))
        return;
      const cached = this.cache.get(tabId);
      if (cached)
        return cached;
      if (!this.storage)
        return;
      const epoch = this.epochs.get(tabId) ?? 0;
      const stored = (await this.storage.get(key(tabId)))[key(tabId)];
      if (this.invalidated.has(tabId) || (this.epochs.get(tabId) ?? 0) !== epoch)
        return;
      if (!isState(stored))
        return;
      this.cache.set(tabId, stored);
      return stored;
    }
    async clear(tabId) {
      this.epochs.set(tabId, (this.epochs.get(tabId) ?? 0) + 1);
      this.invalidated.add(tabId);
      this.cache.delete(tabId);
      await this.queue(tabId, async () => this.storage?.remove?.(key(tabId)));
    }
    queue(tabId, task) {
      const before = this.writes.get(tabId) ?? Promise.resolve();
      const write = before.catch(() => {
        return;
      }).then(task);
      this.writes.set(tabId, write);
      write.finally(() => {
        if (this.writes.get(tabId) === write)
          this.writes.delete(tabId);
      }).catch(() => {
        return;
      });
      return write;
    }
  }
  var key = (tabId) => `${KEY_PREFIX}${tabId}`;
  var isLocator = (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return false;
    const candidate = value;
    return typeof candidate.value === "string" && ["css", "text", "role", "testid", "xpath", "placeholder", "label", "name"].includes(String(candidate.type)) && (candidate.exact === undefined || typeof candidate.exact === "boolean");
  };
  var isState = (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return false;
    const candidate = value;
    if (!Number.isSafeInteger(candidate.version) || Number(candidate.version) < 1)
      return false;
    if (typeof candidate.documentId !== "string" || !candidate.documentId)
      return false;
    if (!candidate.refs || typeof candidate.refs !== "object" || Array.isArray(candidate.refs))
      return false;
    for (const ref of Object.values(candidate.refs)) {
      if (!ref || typeof ref !== "object" || Array.isArray(ref))
        return false;
      const record = ref;
      if (!Number.isFinite(record.x) || !Number.isFinite(record.y) || typeof record.selector !== "string" || !record.selector)
        return false;
      if (typeof record.identity !== "string" || !record.identity)
        return false;
      if (record.locator !== undefined && !isLocator(record.locator))
        return false;
    }
    return true;
  };

  // src/background/visual-runtime-loader.ts
  class VisualRuntimeLoader {
    options;
    installing = new Map;
    constructor(options) {
      this.options = options;
    }
    async ensure(tabId) {
      if (await this.options.probe(tabId))
        return "warm";
      let install = this.installing.get(tabId);
      if (!install) {
        const pending = Promise.resolve().then(() => this.options.inject(tabId)).then(async () => {
          if (!await this.options.probe(tabId))
            throw new Error("Chrome visual runtime did not become ready after injection");
        }).finally(() => {
          if (this.installing.get(tabId) === pending)
            this.installing.delete(tabId);
        });
        install = pending;
        this.installing.set(tabId, install);
      }
      await install;
      return "cold";
    }
  }

  // src/background/visual-lifecycle.ts
  class VisualRequestTracker {
    byRequest = new Map;
    tryTrack(requestId, tabId) {
      for (const candidate of this.byRequest.values()) {
        if (candidate.tabId === tabId)
          return false;
      }
      this.byRequest.set(requestId, { tabId });
      return true;
    }
    untrack(requestId) {
      this.byRequest.delete(requestId);
    }
    tabId(requestId) {
      return this.byRequest.get(requestId)?.tabId;
    }
    interrupt(requestId, reason) {
      const entry = this.byRequest.get(requestId);
      if (!entry)
        return false;
      entry.interruption ??= reason;
      return true;
    }
    interruption(requestId) {
      return this.byRequest.get(requestId)?.interruption;
    }
    requestIdsForTab(tabId) {
      const out = [];
      for (const [requestId, candidate] of this.byRequest) {
        if (candidate.tabId === tabId)
          out.push(requestId);
      }
      return out;
    }
    get size() {
      return this.byRequest.size;
    }
  }
  async function abortVisualRequestsForTab(tracker, tabId, reason, sendAbort) {
    const requestIds = tracker.requestIdsForTab(tabId);
    for (const requestId of requestIds)
      tracker.interrupt(requestId, reason);
    await Promise.allSettled(requestIds.map((requestId) => sendAbort(tabId, requestId)));
    return requestIds.length;
  }

  // ../../packages/desktop/src/main/browser/a11y-tree.ts
  var buildA11yTree = (axTree, maxDepth, includeHidden = false) => {
    const raw = axTree;
    if (!raw || !Array.isArray(raw.nodes))
      return [];
    const nodes = raw.nodes;
    const byId = new Map;
    const childIDs = new Set;
    for (const node of nodes) {
      if (typeof node["nodeId"] === "string" || typeof node["nodeId"] === "number") {
        byId.set(String(node["nodeId"]), node);
      }
      if (Array.isArray(node["childIds"])) {
        for (const child of node["childIds"])
          if (typeof child === "string" || typeof child === "number")
            childIDs.add(String(child));
      }
    }
    const convert = (node, depth) => {
      if (depth > maxDepth)
        return null;
      const role = typeof node["role"] === "object" && node["role"] !== null ? String(node["role"]["value"] ?? "generic") : "generic";
      if (!includeHidden && (role === "none" || role === "presentation"))
        return null;
      const name = typeof node["name"] === "object" && node["name"] !== null ? String(node["name"]["value"] ?? "") : "";
      const value = typeof node["value"] === "object" && node["value"] !== null ? String(node["value"]["value"] ?? undefined) : undefined;
      const states = [];
      if (Array.isArray(node["states"])) {
        for (const state of node["states"]) {
          if (typeof state === "object" && state !== null) {
            const record = state;
            const key = String(record["name"] ?? "");
            if (key && record["value"] !== false)
              states.push(key);
          }
        }
      }
      const children = [];
      for (const child of Array.isArray(node["childIds"]) ? node["childIds"] : []) {
        const childNode = byId.get(String(child));
        if (!childNode)
          continue;
        const converted = convert(childNode, depth + 1);
        if (converted)
          children.push(converted);
      }
      const box = typeof node["boundingBox"] === "object" && node["boundingBox"] !== null ? node["boundingBox"] : {};
      const w = Number(box["width"] ?? 0);
      const h = Number(box["height"] ?? 0);
      const target = w > 0 && h > 0 ? {
        locator: { type: "role", value: name ? `${role}: "${name}"` : role },
        rect: {
          x: Math.round(Number(box["x"] ?? 0)),
          y: Math.round(Number(box["y"] ?? 0)),
          width: Math.round(w),
          height: Math.round(h)
        }
      } : undefined;
      return { role, name, value, states, ...target ? { target } : {}, children };
    };
    const roots = [];
    for (const node of nodes) {
      const id = node["nodeId"];
      const isRoot = (typeof id === "string" || typeof id === "number") && !childIDs.has(String(id));
      if (isRoot) {
        const converted = convert(node, 0);
        if (converted)
          roots.push(converted);
      }
    }
    return roots;
  };

  // ../../packages/desktop/src/main/browser/cdp-input.ts
  var modifierMask = (modifiers) => {
    let mask = 0;
    for (const name of modifiers ?? []) {
      switch (name.toLowerCase()) {
        case "alt":
        case "option":
          mask |= 1;
          break;
        case "ctrl":
        case "control":
          mask |= 2;
          break;
        case "meta":
        case "cmd":
        case "command":
        case "win":
          mask |= 4;
          break;
        case "shift":
          mask |= 8;
          break;
        default:
          throw new Error(`Unsupported browser modifier: ${name}`);
      }
    }
    return mask;
  };
  var KEY_SEQUENCES = {
    enter: { key: "Enter", code: "Enter", virtualKeyCode: 13 },
    return: { key: "Enter", code: "Enter", virtualKeyCode: 13 },
    tab: { key: "Tab", code: "Tab", virtualKeyCode: 9 },
    escape: { key: "Escape", code: "Escape", virtualKeyCode: 27 },
    esc: { key: "Escape", code: "Escape", virtualKeyCode: 27 },
    backspace: { key: "Backspace", code: "Backspace", virtualKeyCode: 8 },
    delete: { key: "Delete", code: "Delete", virtualKeyCode: 46 },
    arrowup: { key: "ArrowUp", code: "ArrowUp", virtualKeyCode: 38 },
    arrowdown: { key: "ArrowDown", code: "ArrowDown", virtualKeyCode: 40 },
    arrowleft: { key: "ArrowLeft", code: "ArrowLeft", virtualKeyCode: 37 },
    arrowright: { key: "ArrowRight", code: "ArrowRight", virtualKeyCode: 39 },
    home: { key: "Home", code: "Home", virtualKeyCode: 36 },
    end: { key: "End", code: "End", virtualKeyCode: 35 },
    pageup: { key: "PageUp", code: "PageUp", virtualKeyCode: 33 },
    pagedown: { key: "PageDown", code: "PageDown", virtualKeyCode: 34 },
    space: { key: " ", code: "Space", virtualKeyCode: 32 },
    " ": { key: " ", code: "Space", virtualKeyCode: 32 }
  };
  for (let index = 1;index <= 12; index++) {
    KEY_SEQUENCES[`f${index}`] = { key: `F${index}`, code: `F${index}`, virtualKeyCode: 111 + index };
  }
  var PUNCTUATION = {
    "-": { code: "Minus", virtualKeyCode: 189 },
    "=": { code: "Equal", virtualKeyCode: 187 },
    "[": { code: "BracketLeft", virtualKeyCode: 219 },
    "]": { code: "BracketRight", virtualKeyCode: 221 },
    "\\": { code: "Backslash", virtualKeyCode: 220 },
    ";": { code: "Semicolon", virtualKeyCode: 186 },
    "'": { code: "Quote", virtualKeyCode: 222 },
    ",": { code: "Comma", virtualKeyCode: 188 },
    ".": { code: "Period", virtualKeyCode: 190 },
    "/": { code: "Slash", virtualKeyCode: 191 },
    "`": { code: "Backquote", virtualKeyCode: 192 }
  };
  var keySequence = (raw) => {
    if (typeof raw !== "string" || !raw.trim())
      throw new Error("Browser key must be nonempty");
    const parts = raw.split("+").map((part) => part.trim());
    if (parts.some((part) => !part))
      throw new Error("Ambiguous browser key combination");
    let modifiers = 0;
    const keys = [];
    for (const part of parts) {
      if (/^(alt|option|ctrl|control|meta|cmd|command|win|shift)$/i.test(part)) {
        modifiers |= modifierMask([part]);
      } else {
        keys.push(part);
      }
    }
    if (keys.length !== 1)
      throw new Error("Browser key combination requires exactly one non-modifier key");
    const base = keys[0];
    const shifted = (modifiers & 8) !== 0;
    const known = KEY_SEQUENCES[base.toLowerCase()];
    let key;
    let code;
    let virtualKeyCode;
    if (known) {
      ({ key, code, virtualKeyCode } = known);
    } else if (/^[a-z]$/i.test(base)) {
      const upper = base.toUpperCase();
      key = shifted ? upper : base.toLowerCase();
      code = `Key${upper}`;
      virtualKeyCode = upper.charCodeAt(0);
    } else if (/^[0-9]$/.test(base)) {
      key = base;
      code = `Digit${base}`;
      virtualKeyCode = base.charCodeAt(0);
    } else if (PUNCTUATION[base]) {
      key = base;
      ({ code, virtualKeyCode } = PUNCTUATION[base]);
    } else {
      throw new Error(`Unsupported browser key: ${base}`);
    }
    const printable = key.length === 1 && (modifiers & 7) === 0;
    return {
      key,
      code,
      virtualKeyCode,
      modifiers,
      ...printable ? { text: key, unmodifiedText: base } : {}
    };
  };
  var modifierNames = (bitmask) => {
    const names = [];
    if (bitmask & 1)
      names.push("alt");
    if (bitmask & 2)
      names.push("ctrl");
    if (bitmask & 4)
      names.push("meta");
    if (bitmask & 8)
      names.push("shift");
    return names;
  };

  // ../../packages/desktop/src/main/browser/browser-evaluation.ts
  var BROWSER_EVALUATION_MAX_BYTES = 64000;
  var evaluationExpression = (script, args) => {
    if (typeof script !== "string" || !script.trim())
      throw new Error("Browser evaluation script must be nonempty");
    if (args === undefined)
      return script;
    if (!Array.isArray(args))
      throw new Error("Browser evaluation args must be an array");
    let encoded;
    try {
      encoded = JSON.stringify(args);
    } catch {
      throw new Error("Browser evaluation args must be JSON-serializable");
    }
    if (!encoded || new TextEncoder().encode(encoded).byteLength > BROWSER_EVALUATION_MAX_BYTES)
      throw new Error("Browser evaluation args are too large");
    return `(() => { const fn = (${script}); if (typeof fn !== "function") throw new TypeError("Browser evaluation with args requires a function expression"); return fn(...${encoded}); })()`;
  };
  var boundedEvaluation = (value, requestedBytes, hostBytes = BROWSER_EVALUATION_MAX_BYTES) => {
    if (requestedBytes !== undefined && (!Number.isSafeInteger(requestedBytes) || requestedBytes < 1))
      throw new Error("maxResultBytes must be a positive integer");
    if (!Number.isSafeInteger(hostBytes) || hostBytes < 1)
      throw new Error("Invalid host evaluation output limit");
    const maxBytes = Math.min(requestedBytes ?? hostBytes, hostBytes, BROWSER_EVALUATION_MAX_BYTES);
    const type = Array.isArray(value) ? "array" : typeof value;
    let serialized;
    try {
      serialized = JSON.stringify(value === undefined ? null : value);
    } catch {
      throw new Error("Browser evaluation result is not JSON-serializable");
    }
    if (serialized === undefined)
      throw new Error("Browser evaluation result cannot be serialized");
    if (new TextEncoder().encode(serialized).byteLength > maxBytes)
      return { result: null, type, truncated: true };
    return { result: value === undefined ? null : value, type, truncated: false };
  };

  // ../../packages/desktop/src/main/browser/browser-webmcp.ts
  var WEBMCP_MAX_INPUT_CHARS = 16384;
  async function inPageWebMcp(request) {
    const location = globalThis.location;
    const origin = location.origin;
    const url = location.href;
    const context = globalThis.document.modelContext;
    const unavailable = {
      supported: false,
      origin,
      url,
      tools: [],
      total: 0,
      truncated: false,
      ...request ? {
        status: "unsupported",
        executionMayHaveOccurred: false,
        output: "This tab does not expose the WebMCP document.modelContext API. Enable WebMCP in the installed browser and reload the site."
      } : {}
    };
    if (!context || typeof context.getTools !== "function" || typeof context.executeTool !== "function") {
      return unavailable;
    }
    const schemaMax = 8192;
    const maxTools = 32;
    const utf8Bytes = (value) => new TextEncoder().encode(value).byteLength;
    const hash = (value) => {
      let result = 2166136261;
      for (let i = 0;i < value.length; i++)
        result = Math.imul(result ^ value.charCodeAt(i), 16777619) >>> 0;
      return result.toString(16).padStart(8, "0") + "-" + value.length;
    };
    try {
      const raw = await context.getTools();
      if (!Array.isArray(raw))
        throw new Error("WebMCP getTools returned an invalid registry");
      const found = [];
      let total = 0;
      for (const candidate of raw.slice(0, 256)) {
        if (!candidate || typeof candidate !== "object")
          continue;
        const tool = candidate;
        if (tool.window !== globalThis.window || tool.origin !== origin)
          continue;
        if (typeof tool.name !== "string" || !tool.name.trim() || tool.name.length > 128 || typeof tool.description !== "string" || tool.description.length > 4096)
          continue;
        const legacyStringInput = typeof tool.inputSchema === "string";
        let schema = tool.inputSchema ?? { type: "object", properties: {} };
        let serialized;
        try {
          if (legacyStringInput) {
            if (utf8Bytes(schema) > schemaMax)
              continue;
            schema = JSON.parse(schema);
          }
          serialized = JSON.stringify(schema);
        } catch {
          continue;
        }
        if (!serialized || utf8Bytes(serialized) > schemaMax)
          continue;
        schema = JSON.parse(serialized);
        const title = typeof tool.title === "string" && tool.title.length <= 256 ? tool.title : undefined;
        let outputSchema;
        if (tool.outputSchema !== undefined && tool.outputSchema !== null) {
          try {
            let rawOutput = tool.outputSchema;
            if (typeof rawOutput === "string") {
              if (utf8Bytes(rawOutput) > schemaMax)
                continue;
              rawOutput = JSON.parse(rawOutput);
            }
            const outputText = JSON.stringify(rawOutput);
            if (!outputText || utf8Bytes(outputText) > schemaMax)
              continue;
            outputSchema = JSON.parse(outputText);
          } catch {
            continue;
          }
        }
        const annotations = {};
        for (const field of ["readOnlyHint", "consequentialHint", "untrustedContentHint", "debugging"]) {
          if (typeof tool.annotations?.[field] === "boolean")
            annotations[field] = tool.annotations[field];
        }
        const signature = "wm1-" + hash(JSON.stringify([
          tool.name,
          title,
          tool.description,
          schema,
          outputSchema,
          annotations
        ]));
        total++;
        found.push({
          raw: tool,
          name: tool.name,
          ...title !== undefined ? { title } : {},
          description: tool.description,
          inputSchema: schema,
          ...outputSchema !== undefined ? { outputSchema } : {},
          signature,
          legacyStringInput,
          ...Object.keys(annotations).length ? { annotations } : {}
        });
      }
      if (request) {
        const matches = found.filter((t) => t.name === request.name);
        if (matches.length !== 1 || matches[0].signature !== request.signature) {
          return {
            supported: true,
            origin,
            url,
            status: "stale-tool",
            executionMayHaveOccurred: false,
            output: "The WebMCP tool registration changed or disappeared. List the tools again and obtain a fresh signature."
          };
        }
        try {
          const value = await context.executeTool(matches[0].raw, matches[0].legacyStringInput ? JSON.stringify(request.input) : request.input);
          const output = typeof value === "string" ? value : JSON.stringify(value);
          if (typeof output !== "string" || utf8Bytes(output) > 48000) {
            return {
              supported: true,
              origin,
              url,
              status: "result-too-large",
              executionMayHaveOccurred: true,
              output: "The website tool returned more than 48,000 characters; the action may already have executed. Inspect the page before any retry."
            };
          }
          return {
            supported: true,
            origin,
            url,
            status: "returned",
            executionMayHaveOccurred: true,
            output
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            supported: true,
            origin,
            url,
            status: "execution-error",
            executionMayHaveOccurred: true,
            output: "Website tool failed or was interrupted: " + message.slice(0, 1200) + ". The action might already have executed; inspect the page before retrying."
          };
        }
      }
      const visible = [];
      let bytes = 38000;
      for (const { name, title, description, inputSchema, outputSchema, signature, annotations } of found.slice(0, maxTools)) {
        const descriptor = {
          name,
          ...title !== undefined ? { title } : {},
          description,
          inputSchema,
          ...outputSchema !== undefined ? { outputSchema } : {},
          signature,
          ...annotations ? { annotations } : {}
        };
        const size = utf8Bytes(JSON.stringify(descriptor));
        if (size > bytes)
          break;
        visible.push(descriptor);
        bytes -= size;
      }
      return {
        supported: true,
        origin,
        url,
        tools: visible,
        total,
        truncated: total > visible.length || raw.length > 256
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        supported: true,
        origin,
        url,
        ...request ? {
          status: "registry-error",
          executionMayHaveOccurred: false,
          output: "WebMCP tool discovery failed: " + message.slice(0, 1000)
        } : { tools: [], total: 0, truncated: false, error: message.slice(0, 1000) }
      };
    }
  }
  function webMcpExpression(request = null) {
    if (request) {
      if (!request.name || request.name.length > 128 || !/^wm1-[0-9a-f]{8}-\d{1,6}$/.test(request.signature) || request.input === null || typeof request.input !== "object" || Array.isArray(request.input)) {
        throw new Error("Invalid WebMCP call metadata or JSON object input");
      }
      const serialized = JSON.stringify(request.input);
      if (!serialized || new TextEncoder().encode(serialized).byteLength > WEBMCP_MAX_INPUT_CHARS)
        throw new Error("WebMCP input exceeds the 16 KiB limit");
    }
    return "(" + inPageWebMcp.toString() + ")(" + JSON.stringify(request) + ")";
  }

  // ../../packages/desktop/src/main/browser/browser-wait.ts
  var waitPredicateExpression = (condition, targetExpression, state = "visible") => {
    if (!condition && !targetExpression)
      throw new Error("wait_for requires condition or target");
    const states = ["visible", "hidden", "attached", "detached", "enabled", "checked"];
    if (!states.includes(state))
      throw new Error(`Unsupported wait state ${state}`);
    let conditionExpression = "true";
    if (condition) {
      switch (condition.type) {
        case "selector":
          conditionExpression = `matchesState((${findLocatorExpression(condition.selector)})())`;
          break;
        case "text":
          if (!condition.text)
            throw new Error("wait_for text condition must be nonempty");
          conditionExpression = `(document.body?.${condition.visible === false ? "textContent" : "innerText"} ?? "").includes(${JSON.stringify(condition.text)})`;
          break;
        case "url":
          if (!condition.pattern)
            throw new Error("wait_for URL pattern must be nonempty");
          conditionExpression = `location.href.includes(${JSON.stringify(condition.pattern)})`;
          break;
        case "expression":
          if (!condition.script.trim())
            throw new Error("wait_for expression must be nonempty");
          conditionExpression = `Boolean((${condition.script}))`;
          break;
        default:
          throw new Error("Unsupported wait condition");
      }
    }
    return `(() => {
    const matchesState = (el) => {
      const attached = !!el && el.isConnected;
      if (${JSON.stringify(state)} === "attached") return attached;
      if (${JSON.stringify(state)} === "detached") return !attached;
      if (${JSON.stringify(state)} === "enabled") return attached && !el.matches(":disabled") && el.getAttribute("aria-disabled") !== "true";
      if (${JSON.stringify(state)} === "checked") return attached && (el.checked === true || el.getAttribute("aria-checked") === "true");
      const rect = attached ? el.getBoundingClientRect() : null;
      const style = attached ? getComputedStyle(el) : null;
      const visible = attached && !!rect && rect.width > 0 && rect.height > 0 && style?.display !== "none" && style?.visibility !== "hidden";
      return ${JSON.stringify(state)} === "hidden" ? !visible : visible;
    };
    const conditionSatisfied = !!(${conditionExpression});
    const targetSatisfied = ${targetExpression ? `matchesState((${targetExpression}))` : "true"};
    return { satisfied: conditionSatisfied && targetSatisfied };
  })()`;
  };

  // ../../packages/desktop/src/main/browser/browser-scroll.ts
  var scrollExpression = (targetExpression, input) => {
    if (!input?.delta && !input?.to)
      throw new Error("Scroll requires delta or to");
    const dx = input.delta?.x ?? 0;
    const dy = input.delta?.y ?? 0;
    if (![dx, dy].every((value) => Number.isFinite(value) && Math.abs(value) <= 50000))
      throw new Error("Scroll delta must be finite and within 50000 CSS pixels");
    const mode = input.to ?? "delta";
    if (!["delta", "top", "bottom", "start", "end"].includes(mode))
      throw new Error("Unsupported scroll destination");
    const target = targetExpression ?? "null";
    return `(() => {
    const wanted = ${target};
    if (${targetExpression ? "true" : "false"} && (!wanted || wanted.isConnected !== true))
      return { notFound: true };
    const scrollable = (element) => {
      const style = getComputedStyle(element);
      const vertical = element.scrollHeight > element.clientHeight &&
        /^(auto|scroll|overlay)$/.test(style.overflowY);
      const horizontal = element.scrollWidth > element.clientWidth &&
        /^(auto|scroll|overlay)$/.test(style.overflowX);
      return vertical || horizontal;
    };
    let scroller = window;
    if (wanted) {
      let node = wanted;
      while (node && node !== document.documentElement && node !== document.body) {
        if (scrollable(node)) { scroller = node; break; }
        node = node.parentElement;
      }
    }
    if (${JSON.stringify(mode)} === "delta") {
      scroller.scrollBy({ left: ${dx}, top: ${dy}, behavior: "instant" });
    } else {
      const left = ${JSON.stringify(mode)} === "start" ? 0 :
        ${JSON.stringify(mode)} === "end" ? (scroller === window ? document.documentElement.scrollWidth : scroller.scrollWidth) :
        (scroller === window ? window.scrollX : scroller.scrollLeft);
      const top = ${JSON.stringify(mode)} === "top" ? 0 :
        ${JSON.stringify(mode)} === "bottom" ? (scroller === window ? document.documentElement.scrollHeight : scroller.scrollHeight) :
        (scroller === window ? window.scrollY : scroller.scrollTop);
      scroller.scrollTo({ left, top, behavior: "instant" });
    }
    const viewport = { width: innerWidth, height: innerHeight, dpr: devicePixelRatio, scrollX: window.scrollX, scrollY: window.scrollY };
    const scrollX = scroller === window ? window.scrollX : scroller.scrollLeft;
    const scrollY = scroller === window ? window.scrollY : scroller.scrollTop;
    return { ok: true, viewport, scrollX, scrollY };
  })()`;
  };

  // ../../packages/desktop/src/main/browser/browser-typing.ts
  var MAX_BROWSER_TYPE_BYTES = 64000;
  var validateTypingText = (text) => {
    if (typeof text !== "string")
      throw new Error("Typing requires a text string");
    if (new TextEncoder().encode(text).byteLength > MAX_BROWSER_TYPE_BYTES)
      throw new Error("Typing exceeds the 64000-byte input limit");
  };
  var prepareTypingExpression = (targetExpression, clear, receiptID) => {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(receiptID))
      throw new Error("Invalid typing receipt identity");
    const target = targetExpression ?? "document.activeElement";
    const receipt = JSON.stringify(`__openfork_type_receipt_${receiptID}`);
    return `(() => {
    const el = ${target};
    if (!el) return { ok: false, reason: "not-found" };
    if (!el.ownerDocument || !el.isConnected)
      return { ok: false, reason: "detached" };
    // An element inside a same-origin iframe has a different Window realm;
    // instanceof against the top-frame constructors is otherwise false.
    const realm = el.ownerDocument.defaultView;
    const isInput = el instanceof realm.HTMLInputElement;
    const isTextarea = el instanceof realm.HTMLTextAreaElement;
    const editable = !!el?.isContentEditable;
    if ((!isInput && !isTextarea && !editable) || el.disabled || el.readOnly)
      return { ok: false, reason: "not-editable" };
    if (isInput && !["text","search","email","password","url","tel","number"].includes(el.type))
      return { ok: false, reason: "unsupported-input" };
    if (Object.prototype.hasOwnProperty.call(window, ${receipt}))
      return { ok: false, reason: "receipt-conflict" };
    el.focus();
    const ownerDocument = el.ownerDocument;
    if (ownerDocument.activeElement !== el) return { ok: false, reason: "focus-failed" };
    const value = () => editable ? el.textContent ?? "" : el.value ?? "";
    const beforeLength = value().length;
    if (isInput || isTextarea) {
      try {
        if (${clear}) el.select();
        else el.setSelectionRange(el.value.length, el.value.length);
      } catch {
        if (${clear}) return { ok: false, reason: "selection-unsupported" };
      }
    } else {
      const selection = ownerDocument.defaultView.getSelection();
      if (!selection) return { ok: false, reason: "selection-unavailable" };
      const range = ownerDocument.createRange();
      range.selectNodeContents(el);
      if (!${clear}) range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    const state = { el, document: ownerDocument, topDocument: document, beforeLength, eventCount: 0, trustedCount: 0, handler: null };
    const onInput = (event) => {
      if (event.target !== el) return;
      state.eventCount++;
      if (event.isTrusted === true) state.trustedCount++;
    };
    state.handler = onInput;
    el.addEventListener("input", onInput, true);
    Object.defineProperty(window, ${receipt}, { configurable: true, value: state });
    return { ok: true, editable, beforeLength };
  })()`;
  };
  var typingReceiptAliveExpression = (receiptID) => {
    const receipt = JSON.stringify(`__openfork_type_receipt_${receiptID}`);
    return `(() => { const r = window[${receipt}]; return !!r && r.topDocument === document &&
    r.document === r.el.ownerDocument && r.document.activeElement === r.el && r.el.isConnected; })()`;
  };
  var finishTypingExpression = (text, clear, receiptID) => {
    validateTypingText(text);
    const receipt = JSON.stringify(`__openfork_type_receipt_${receiptID}`);
    const expected = JSON.stringify(text);
    return `(() => {
    const key = ${receipt};
    const state = window[key];
    if (!state) return { ok: false, reason: "receipt-lost" };
    delete window[key];
    state.el.removeEventListener("input", state.handler, true);
    if (state.topDocument !== document || state.document !== state.el.ownerDocument ||
      !state.el.isConnected || state.document.activeElement !== state.el)
      return { ok: false, reason: "document-or-focus-changed" };
    const el = state.el;
    const editable = !!el.isContentEditable;
    const value = editable ? el.textContent ?? "" : el.value ?? "";
    const text = ${expected};
    const accepted = ${clear}
      ? value === text
      : value.endsWith(text) && value.length === state.beforeLength + text.length;
    const wasNoOp = text.length === 0 && (!${clear} || state.beforeLength === 0);
    if (!accepted || (!wasNoOp && state.eventCount === 0))
      return { ok: false, reason: "native-edit-not-observed", inputEvents: state.eventCount, trustedEvents: state.trustedCount };
    const start = editable ? value.length : (typeof el.selectionStart === "number" ? el.selectionStart : value.length);
    const end = editable ? value.length : (typeof el.selectionEnd === "number" ? el.selectionEnd : start);
    return { ok: true, start, end, inputEvents: state.eventCount, trustedEvents: state.trustedCount };
  })()`;
  };
  var disposeTypingExpression = (receiptID) => {
    const receipt = JSON.stringify(`__openfork_type_receipt_${receiptID}`);
    return `(() => { const r = window[${receipt}]; if (!r) return false; delete window[${receipt}]; r.el?.removeEventListener("input", r.handler, true); return true; })()`;
  };

  // ../../packages/desktop/src/main/browser/browser-keypress.ts
  var prepareKeypressExpression = (targetExpression, receiptID) => {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(receiptID))
      throw new Error("Invalid keyboard receipt identity");
    const receipt = JSON.stringify(`__openfork_key_receipt_${receiptID}`);
    return `(() => {
    const explicit = ${targetExpression ? "true" : "false"};
    const el = ${targetExpression ?? "document.activeElement"};
    if (explicit && (!el || !el.isConnected || typeof el.focus !== "function"))
      return { ok: false, reason: "missing-or-nonfocusable" };
    if (!explicit && el?.tagName === "IFRAME")
      return { ok: false, reason: "frame-focus-needs-explicit-target" };
    const ownerDocument = el?.ownerDocument ?? document;
    if (explicit) el.focus();
    if (explicit && ownerDocument.activeElement !== el)
      return { ok: false, reason: "focus-rejected" };
    const focus = ownerDocument.activeElement;
    const observed = [];
    const handler = (event) => {
      if (focus && !(event.target === focus || focus.contains?.(event.target))) return;
      observed.push({
        key: event.key, code: event.code, trusted: event.isTrusted === true,
        modifiers: (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) |
          (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0)
      });
    };
    if (Object.prototype.hasOwnProperty.call(window, ${receipt}))
      return { ok: false, reason: "receipt-conflict" };
    ownerDocument.addEventListener("keydown", handler, true);
    Object.defineProperty(window, ${receipt}, {
      configurable: true, value: { document: ownerDocument, topDocument: document, focus, handler, observed }
    });
    return { ok: true };
  })()`;
  };
  var finishKeypressExpression = (receiptID, key, code, modifiers) => {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(receiptID))
      throw new Error("Invalid keyboard receipt identity");
    const receipt = JSON.stringify(`__openfork_key_receipt_${receiptID}`);
    return `(() => {
    const name = ${receipt};
    const receipt = window[name];
    if (!receipt) return { ok: false, reason: "receipt-lost" };
    delete window[name];
    receipt.document.removeEventListener("keydown", receipt.handler, true);
    if (receipt.topDocument !== document ||
        (receipt.focus && (!receipt.focus.isConnected || receipt.focus.ownerDocument !== receipt.document)))
      return { ok: false, reason: "document-changed" };
    if (receipt.focus && receipt.document.activeElement !== receipt.focus)
      return { ok: false, reason: "focus-changed" };
    const matches = receipt.observed.filter(event =>
      event.trusted && event.key === ${JSON.stringify(key)} &&
      event.code === ${JSON.stringify(code)} && event.modifiers === ${modifiers});
    return { ok: matches.length > 0, reason: matches.length ? undefined : "native-keydown-not-observed",
      observed: receipt.observed.length, matched: matches.length };
  })()`;
  };
  var disposeKeypressExpression = (receiptID) => {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(receiptID))
      throw new Error("Invalid keyboard receipt identity");
    const receipt = JSON.stringify(`__openfork_key_receipt_${receiptID}`);
    return `(() => {
    const receipt = window[${receipt}];
    if (!receipt) return false;
    delete window[${receipt}];
    receipt.document.removeEventListener("keydown", receipt.handler, true);
    return true;
  })()`;
  };

  // ../../packages/desktop/src/main/browser/browser-click.ts
  function prepareClickExpression(x, y, button, receiptID, targetExpression) {
    if (![x, y].every((value) => Number.isFinite(value) && value >= 0 && value <= 1e5))
      throw new Error("Click coordinates must be finite and bounded");
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(receiptID))
      throw new Error("Invalid click receipt identity");
    const receipt = JSON.stringify(`__openfork_click_receipt_${receiptID}`);
    const eventName = button === "left" ? "click" : button === "middle" ? "auxclick" : "contextmenu";
    const buttonIndex = button === "left" ? 0 : button === "middle" ? 1 : 2;
    return `(() => {
    const x = ${x}, y = ${y};
    if (x >= innerWidth || y >= innerHeight) return { ok: false, reason: "outside-viewport" };
    const hit = document.elementFromPoint(x, y);
    const el = ${targetExpression ?? "hit"};
    if (!el || !el.isConnected || !hit) return { ok: false, reason: "missing-or-obscured" };
    // A frame-local target has a top-frame hit of <iframe>; an open shadow
    // target may have a top-frame hit of its host. Require that exact top-level
    // container to be hit, then verify the actual trusted event at the
    // target's ownerDocument rather than trusting the CDP command.
    let topTarget = el;
    let depth = 0;
    while (topTarget.ownerDocument !== document && depth++ < 4) {
      topTarget = topTarget.ownerDocument.defaultView?.frameElement;
      if (!topTarget || !topTarget.isConnected) return { ok: false, reason: "frame-disconnected" };
    }
    if (!topTarget || topTarget.ownerDocument !== document)
      return { ok: false, reason: "frame-depth-exceeded" };
    let root = topTarget.getRootNode?.();
    while (root && root.host) {
      topTarget = root.host;
      root = topTarget.getRootNode?.();
    }
    const rect = el.getBoundingClientRect();
    const style = el.ownerDocument.defaultView.getComputedStyle(el);
    if (rect.width <= 0 || rect.height <= 0 ||
        style.visibility === "hidden" || style.display === "none" || style.pointerEvents === "none")
      return { ok: false, reason: "not-visible" };
    if (el.matches?.(":disabled") || el.getAttribute?.("aria-disabled") === "true")
      return { ok: false, reason: "disabled" };
    if (!(topTarget === hit || topTarget.contains?.(hit)))
      return { ok: false, reason: "pointer-intercepted" };
    // The top document sees an iframe as one hit target. Check the *actual*
    // element hit inside its same-origin document before sending any mouse
    // event; otherwise an overlay inside that frame could receive the click.
    const frames = [];
    let owner = el.ownerDocument;
    while (owner !== document && frames.length < 4) {
      const frame = owner.defaultView?.frameElement;
      if (!frame || frame.tagName !== "IFRAME")
        return { ok: false, reason: "frame-disconnected" };
      frames.unshift(frame);
      owner = frame.ownerDocument;
    }
    if (owner !== document) return { ok: false, reason: "frame-depth-exceeded" };
    let localX = x, localY = y;
    for (const frame of frames) {
      const outer = frame.getBoundingClientRect();
      if (!(frame.offsetWidth > 0 && frame.offsetHeight > 0))
        return { ok: false, reason: "frame-geometry" };
      const transform = frame.ownerDocument.defaultView.getComputedStyle(frame).transform;
      if (transform && transform !== "none") {
        const matrix = new DOMMatrixReadOnly(transform);
        if (!matrix.is2D || Math.abs(matrix.b) > 1e-6 || Math.abs(matrix.c) > 1e-6)
          return { ok: false, reason: "frame-transform" };
      }
      const scaleX = outer.width / frame.offsetWidth, scaleY = outer.height / frame.offsetHeight;
      if (!(scaleX > 0 && scaleY > 0))
        return { ok: false, reason: "frame-geometry" };
      localX = (localX - outer.x) / scaleX - frame.clientLeft;
      localY = (localY - outer.y) / scaleY - frame.clientTop;
    }
    const innerRoot = el.getRootNode?.();
    const innerHit = innerRoot?.host && typeof innerRoot.elementFromPoint === "function"
      ? innerRoot.elementFromPoint(localX, localY)
      : el.ownerDocument.elementFromPoint(localX, localY);
    if (!(innerHit === el || el.contains?.(innerHit)))
      return { ok: false, reason: "inner-pointer-intercepted" };
    if (Object.prototype.hasOwnProperty.call(window, ${receipt}))
      return { ok: false, reason: "receipt-conflict" };
    let count = 0;
    const handler = (event) => {
      if (event.isTrusted !== true || event.button !== ${buttonIndex}) return;
      if (!event.composedPath().includes(el) &&
          !(el.contains?.(event.target)) && event.target !== el) return;
      count++;
    };
    const eventDocument = el.ownerDocument;
    eventDocument.addEventListener(${JSON.stringify(eventName)}, handler, true);
    Object.defineProperty(window, ${receipt}, {
      configurable: true,
      value: { document: eventDocument, el, handler, count: () => count, eventName: ${JSON.stringify(eventName)} }
    });
    return { ok: true };
  })()`;
  }
  function finishClickExpression(receiptID) {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(receiptID))
      throw new Error("Invalid click receipt identity");
    const receipt = JSON.stringify(`__openfork_click_receipt_${receiptID}`);
    return `(() => {
    const name = ${receipt};
    const state = window[name];
    if (!state) return { ok: false, reason: "receipt-lost" };
    delete window[name];
    state.document.removeEventListener(state.eventName, state.handler, true);
    if (state.document !== state.el.ownerDocument || !state.el.isConnected)
      return { ok: false, reason: "document-changed" };
    const count = state.count();
    return { ok: count > 0, reason: count > 0 ? undefined : "trusted-click-not-observed", count };
  })()`;
  }
  function disposeClickExpression(receiptID) {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(receiptID))
      throw new Error("Invalid click receipt identity");
    const receipt = JSON.stringify(`__openfork_click_receipt_${receiptID}`);
    return `(() => {
    const name = ${receipt};
    const state = window[name];
    if (!state) return false;
    delete window[name];
    state.document.removeEventListener(state.eventName, state.handler, true);
    return true;
  })()`;
  }

  // ../../packages/desktop/src/main/browser/browser-observation.ts
  var LIMIT_EVENTS = 300;
  var LIMIT_BYTES = 48 * 1024;
  var LIMIT_DURATION = 60000;
  var MAX_CAPTURES = 8;
  var RETAIN_MS = 5 * 60000;
  var textBytes = (data) => new TextEncoder().encode(JSON.stringify(data)).byteLength;
  var record = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : {};
  var safeString = (value, maxLength = 80) => typeof value === "string" ? value.slice(0, maxLength) : "";
  function requestFingerprint(input, captureId) {
    if (typeof input !== "string" || !input || input.length > 256)
      return "";
    const mask = (1n << 64n) - 1n;
    let a = 0xcbf29ce484222325n;
    let b = 0x84222325cbf29ce4n;
    for (let index = 0;index < captureId.length + input.length; index++) {
      const code = index < captureId.length ? captureId.charCodeAt(index) : input.charCodeAt(index - captureId.length);
      a = (a ^ BigInt(code)) * 0x100000001b3n & mask;
      b = (b ^ BigInt(code)) * 0x100000001b3n & mask;
      b ^= b >> 29n;
    }
    return a.toString(16).padStart(16, "0") + b.toString(16).padStart(16, "0");
  }
  var safeResourceType = (value) => {
    const type = safeString(value, 30);
    return [
      "Document",
      "Stylesheet",
      "Image",
      "Media",
      "Font",
      "Script",
      "TextTrack",
      "XHR",
      "Fetch",
      "EventSource",
      "WebSocket",
      "Manifest",
      "Other"
    ].includes(type) ? type : "Other";
  };
  var safeHttpMethod = (value) => {
    const method = safeString(value, 12).toUpperCase();
    return ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(method) ? method : "OTHER";
  };
  var safeErrorName = (value) => {
    const name = safeString(value, 45);
    return [
      "Error",
      "TypeError",
      "ReferenceError",
      "SyntaxError",
      "RangeError",
      "URIError",
      "EvalError",
      "AggregateError",
      "DOMException"
    ].includes(name) ? name : undefined;
  };
  var safeHeaderNames = (headers) => Object.keys(record(headers)).filter((key) => /^(content-type|content-length|cache-control|accept|vary|etag|date|server|content-encoding)$/i.test(key)).map((key) => key.toLowerCase()).slice(0, 12);
  function redactedUrl(input) {
    if (typeof input !== "string" || input.length > 16384)
      return "[redacted-url]";
    try {
      const value = new URL(input);
      if (value.protocol !== "http:" && value.protocol !== "https:")
        return "[redacted-url]";
      return `${value.protocol}//${value.host}${value.pathname === "/" ? "/" : "/[path-redacted]"}`;
    } catch {
      return "[redacted-url]";
    }
  }

  class BrowserObservationCapture {
    now;
    captures = new Map;
    keys = new Map;
    constructor(now = Date.now) {
      this.now = now;
    }
    start(tabId, captureId, options, principalKey = "test-principal") {
      this.prune();
      if (!tabId || !principalKey || !captureId || !/^[A-Za-z0-9_-]{1,128}$/.test(captureId))
        throw new Error("Observation requires a valid tab/capture identity");
      if (!["console", "network", "both"].includes(options.kind))
        throw new Error("Observation kind must be console, network or both");
      const maxEvents = options.maxEvents ?? 150;
      const durationMs = options.durationMs ?? 30000;
      const filter = options.filter ?? "";
      if (!Number.isSafeInteger(maxEvents) || maxEvents < 1 || maxEvents > LIMIT_EVENTS)
        throw new Error("Observation maxEvents must be between 1 and 300");
      if (!Number.isSafeInteger(durationMs) || durationMs < 100 || durationMs > LIMIT_DURATION)
        throw new Error("Observation durationMs must be between 100 and 60000");
      if (typeof filter !== "string" || filter.length > 120)
        throw new Error("Observation filter must be a bounded literal string");
      const existing = this.keys.get(tabId);
      if (existing && this.captures.get(existing)?.active)
        throw new Error("Observation already active on this tab");
      if (this.captures.size >= MAX_CAPTURES)
        throw new Error("Too many retained browser observations");
      const state = {
        tabId,
        principalKey,
        captureId,
        startedAt: this.now(),
        endsAt: this.now() + durationMs,
        active: true,
        kind: options.kind,
        filter: filter.toLowerCase(),
        maxEvents,
        totalBytes: 0,
        dropped: 0,
        events: [],
        requestRefs: new Map
      };
      this.captures.set(captureId, state);
      this.keys.set(tabId, captureId);
      return this.project(state);
    }
    accept(tabId, method, raw) {
      const captureId = this.keys.get(tabId);
      if (!captureId)
        return;
      const state = this.captures.get(captureId);
      if (!state?.active)
        return;
      if (this.now() >= state.endsAt) {
        this.end(state, "deadline");
        return;
      }
      const value = record(raw);
      let event;
      const at = this.now();
      if (state.kind !== "network" && (method === "Runtime.exceptionThrown" || method === "Log.entryAdded" || method === "Runtime.consoleAPICalled")) {
        const entry = method === "Log.entryAdded" ? record(value.entry) : value;
        const type = safeString(entry.type ?? (method === "Runtime.exceptionThrown" ? "exception" : ""), 40);
        if (method === "Runtime.consoleAPICalled" && type !== "error" && type !== "warning" && type !== "warn")
          return;
        event = {
          kind: "console",
          at,
          severity: type === "warning" || type === "warn" ? "warning" : "error",
          type: method === "Runtime.exceptionThrown" ? "exception" : type === "warning" || type === "warn" ? "warning" : "error",
          ...method === "Runtime.exceptionThrown" && safeErrorName(record(record(value.exceptionDetails).exception).className) ? { errorName: safeErrorName(record(record(value.exceptionDetails).exception).className) } : {}
        };
      }
      if (state.kind !== "console") {
        const request = record(value.request);
        const response = record(value.response);
        const fingerprint = requestFingerprint(value.requestId, state.captureId);
        let requestID = fingerprint ? state.requestRefs.get(fingerprint) : undefined;
        if (!requestID && fingerprint && state.requestRefs.size < state.maxEvents) {
          requestID = `r${state.requestRefs.size + 1}`;
          state.requestRefs.set(fingerprint, requestID);
        }
        const resourceType = safeResourceType(value.type);
        if (method === "Network.requestWillBeSent") {
          event = {
            kind: "request",
            at,
            requestID: requestID ?? "",
            method: safeHttpMethod(request.method),
            url: redactedUrl(request.url),
            resourceType,
            headerNames: safeHeaderNames(request.headers)
          };
        } else if (method === "Network.responseReceived") {
          event = {
            kind: "response",
            at,
            requestID: requestID ?? "",
            url: redactedUrl(response.url),
            status: Number.isSafeInteger(response.status) ? Number(response.status) : undefined,
            resourceType,
            headerNames: safeHeaderNames(response.headers)
          };
        } else if (method === "Network.loadingFailed") {
          event = { kind: "failed", at, requestID: requestID ?? "", resourceType };
        }
      }
      if (!event)
        return;
      if (state.filter && !JSON.stringify(event).toLowerCase().includes(state.filter))
        return;
      const bytes = textBytes(event);
      if (bytes > 1024 || state.events.length >= state.maxEvents || state.totalBytes + bytes > LIMIT_BYTES) {
        state.dropped++;
        return;
      }
      state.events.push(event);
      state.totalBytes += bytes;
    }
    status(tabId, captureId, principalKey = "test-principal") {
      this.prune();
      const found = captureId ?? this.keys.get(tabId);
      const state = found ? this.captures.get(found) : undefined;
      if (!state || state.tabId !== tabId || state.principalKey !== principalKey)
        return null;
      if (state.active && this.now() >= state.endsAt)
        this.end(state, "deadline");
      return this.project(state);
    }
    stop(tabId, captureId, reason = "user", principalKey = "test-principal") {
      const state = this.captures.get(captureId);
      if (!state || state.tabId !== tabId || state.principalKey !== principalKey)
        return null;
      if (state.active)
        this.end(state, this.now() >= state.endsAt ? "deadline" : reason);
      return this.project(state);
    }
    cancel(tabId, captureId, principalKey = "test-principal") {
      const state = this.captures.get(captureId);
      if (!state || state.tabId !== tabId || state.principalKey !== principalKey)
        return false;
      this.end(state, "cancelled");
      this.captures.delete(captureId);
      if (this.keys.get(tabId) === captureId)
        this.keys.delete(tabId);
      return true;
    }
    clearTab(tabId) {
      for (const [id, state] of this.captures) {
        if (state.tabId !== tabId)
          continue;
        if (state.active)
          this.end(state, "tab-closed");
        this.captures.delete(id);
      }
      this.keys.delete(tabId);
    }
    exportHar(tabId, captureId, principalKey = "test-principal") {
      const state = this.captures.get(captureId);
      if (!state || state.tabId !== tabId || state.principalKey !== principalKey || state.active || state.kind === "console")
        return null;
      const requests = new Map;
      const responses = new Map;
      for (const item of state.events) {
        if (item.requestID && item.kind === "request")
          requests.set(item.requestID, item);
        if (item.requestID && item.kind === "response")
          responses.set(item.requestID, item);
      }
      const entries = [...requests].slice(0, LIMIT_EVENTS).map(([id, request]) => {
        const response = responses.get(id);
        return {
          startedDateTime: new Date(request.at).toISOString(),
          time: Math.max(0, (response?.at ?? request.at) - request.at),
          request: {
            method: request.method || "GET",
            url: request.url ?? "[redacted-url]",
            httpVersion: "unknown",
            cookies: [],
            headers: (request.headerNames ?? []).map((name) => ({ name, value: "[redacted]" })),
            queryString: [],
            headersSize: -1,
            bodySize: -1
          },
          response: {
            status: response?.status ?? 0,
            statusText: "",
            httpVersion: "unknown",
            cookies: [],
            headers: (response?.headerNames ?? []).map((name) => ({ name, value: "[redacted]" })),
            content: { size: 0, mimeType: "application/octet-stream", comment: "body not captured" },
            redirectURL: "",
            headersSize: -1,
            bodySize: -1
          },
          cache: {},
          timings: { send: -1, wait: -1, receive: -1 },
          comment: response ? "Sanitized CDP observation; timing incomplete" : "Incomplete request; response not observed"
        };
      });
      const har = { log: {
        version: "1.2",
        creator: { name: "OpenFork", version: "1" },
        comment: "Privacy-safe HAR: URL paths/query, credentials, bodies and header values redacted before capture",
        entries
      } };
      const bytes = textBytes(har);
      if (bytes > LIMIT_BYTES)
        throw new Error("Sanitized HAR exceeds the browser result budget");
      return { har, bytes };
    }
    project(state) {
      return {
        tabId: state.tabId,
        captureId: state.captureId,
        startedAt: state.startedAt,
        endsAt: state.endsAt,
        active: state.active,
        ...state.stoppedReason ? { stoppedReason: state.stoppedReason } : {},
        events: state.events.slice(-40),
        count: state.events.length,
        dropped: state.dropped,
        truncated: state.dropped > 0 || state.events.length > 40
      };
    }
    end(state, reason) {
      state.active = false;
      state.stoppedReason = reason;
      state.stoppedAt = this.now();
    }
    prune() {
      for (const [id, state] of this.captures) {
        if (state.active && this.now() >= state.endsAt)
          this.end(state, "deadline");
        if (!state.active && this.now() - (state.stoppedAt ?? state.endsAt) >= RETAIN_MS) {
          this.captures.delete(id);
          if (this.keys.get(state.tabId) === id)
            this.keys.delete(state.tabId);
        }
      }
    }
  }

  // src/background/recording.ts
  var MAX_CAPTURE_MS = 60000;
  var MAX_CAPTURE_BYTES = 25 * 1024 * 1024;
  var MAX_FRAME_CHARS = 2 * 1024 * 1024;
  var MAX_FRAMES = 720;
  var STOP_ACK_TIMEOUT_MS = 5000;
  function failure(message, tag = "BrowserOperationFailed") {
    return Object.assign(new Error(message), { tag, retryable: false });
  }

  class ChromeRecordingCapture {
    debuggerApi;
    now;
    byTab = new Map;
    cleanups = new Map;
    starting = new Map;
    constructor(debuggerApi, now = Date.now) {
      this.debuggerApi = debuggerApi;
      this.now = now;
    }
    get activeCount() {
      return [...this.byTab.values()].filter((capture) => capture.active).length;
    }
    current() {
      const active = [...this.byTab.values()].find((capture) => capture.active);
      return active ? { active: true, recordingId: active.recordingId } : { active: false };
    }
    async start(tabId, principalKey, input) {
      if (!Number.isSafeInteger(tabId) || tabId < 1 || !principalKey)
        throw failure("Recording requires an explicitly owned tab", "BrowserPermissionDenied");
      const format = input.format ?? "jpeg-sequence";
      if (format !== "jpeg-sequence" && format !== "webm")
        throw failure("Chrome GIF recording is not supported", "BrowserUnsupportedOperation");
      if (input.includeAudio)
        throw failure("Chrome audio recording is not supported", "BrowserUnsupportedOperation");
      const maxBytes = input.maxBytes ?? MAX_CAPTURE_BYTES;
      const maxDurationMs = input.maxDurationMs ?? MAX_CAPTURE_MS;
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 65536 || maxBytes > MAX_CAPTURE_BYTES || !Number.isSafeInteger(maxDurationMs) || maxDurationMs < 1000 || maxDurationMs > MAX_CAPTURE_MS)
        throw failure("Recording limits must be 64KiB–25MiB and 1–60 seconds");
      await this.starting.get(tabId)?.catch(() => {
        return;
      });
      await this.cleanups.get(tabId);
      if (this.byTab.size > 0)
        throw failure("A Chrome recording is already captured or awaiting export");
      if (!this.debuggerApi.isAttached(tabId))
        throw failure("Chrome debugger is not attached", "BrowserNotAttached");
      const recordingId = crypto.randomUUID();
      const startedAt = this.now();
      const state = {
        tabId,
        principalKey,
        recordingId,
        startedAt,
        format,
        maxBytes,
        maxDurationMs,
        encodedBytes: 0,
        frames: [],
        active: true,
        cancelled: false,
        timeout: undefined,
        retention: undefined,
        removeEvent: () => {},
        removeDetach: () => {}
      };
      this.byTab.set(tabId, state);
      state.removeEvent = this.debuggerApi.onEvent((sourceTabId, method, params) => {
        if (sourceTabId !== tabId || method !== "Page.screencastFrame" || state.cancelled)
          return;
        const frame = params && typeof params === "object" ? params : {};
        const sessionId = frame.sessionId;
        if (typeof sessionId === "number" && Number.isSafeInteger(sessionId) && sessionId >= 0)
          this.debuggerApi.sendCommand(tabId, "Page.screencastFrameAck", { sessionId }).catch(() => {
            return;
          });
        if (!state.active)
          return;
        const data = frame.data;
        if (typeof data !== "string" || data.length < 16 || data.length > MAX_FRAME_CHARS || !data.startsWith("/9j/") || !/^[A-Za-z0-9+/]+={0,2}$/.test(data))
          return;
        if (state.frames.length >= MAX_FRAMES || state.encodedBytes + data.length > state.maxBytes) {
          this.finish(state);
          return;
        }
        state.frames.push(data);
        state.encodedBytes += data.length;
      });
      state.removeDetach = this.debuggerApi.onDetach((detachedTab) => {
        if (detachedTab === tabId)
          this.release(tabId, state.recordingId);
      });
      state.timeout = setTimeout(() => {
        this.finish(state);
      }, maxDurationMs);
      state.retention = setTimeout(() => {
        this.release(tabId, state.recordingId);
      }, maxDurationMs + 5 * 60000);
      state.timeout.unref?.();
      state.retention.unref?.();
      const startup = (async () => {
        try {
          await this.debuggerApi.sendCommand(tabId, "Page.enable", {});
          if (this.byTab.get(tabId) !== state || !state.active || state.cancelled)
            throw failure("Recording was revoked before screencast start", "BrowserControlInterrupted");
          await this.debuggerApi.sendCommand(tabId, "Page.startScreencast", {
            format: "jpeg",
            quality: 70,
            maxWidth: 1280,
            maxHeight: 720,
            everyNthFrame: 1
          });
          if (this.byTab.get(tabId) !== state || !state.active || state.cancelled)
            throw failure("Recording was revoked before startup completed", "BrowserControlInterrupted");
        } catch (error) {
          if (this.debuggerApi.isAttached(tabId))
            await this.debuggerApi.sendCommand(tabId, "Page.stopScreencast", {}).catch(() => {
              return;
            });
          await this.release(tabId, state.recordingId);
          throw error;
        }
      })();
      this.starting.set(tabId, startup);
      try {
        await startup;
      } finally {
        if (this.starting.get(tabId) === startup)
          this.starting.delete(tabId);
      }
      return { recording: { recordingId, tabId: String(tabId), format, startedAt } };
    }
    finish(state) {
      if (state.stopPromise)
        return state.stopPromise;
      state.active = false;
      state.stoppedAt = this.now();
      clearTimeout(state.timeout);
      state.removeEvent();
      state.removeDetach();
      if (!this.debuggerApi.isAttached(state.tabId))
        state.stopFailed = true;
      state.stopPromise = this.debuggerApi.isAttached(state.tabId) ? (async () => {
        let timer;
        try {
          await Promise.race([
            this.debuggerApi.sendCommand(state.tabId, "Page.stopScreencast", {}),
            new Promise((_resolve, reject) => {
              timer = setTimeout(() => reject(new Error("CDP stop acknowledgement timed out")), STOP_ACK_TIMEOUT_MS);
              timer.unref?.();
            })
          ]);
        } catch {
          state.stopFailed = true;
          await this.debuggerApi.detach?.(state.tabId).catch(() => {
            return;
          });
        } finally {
          if (timer)
            clearTimeout(timer);
        }
      })() : Promise.resolve();
      return state.stopPromise;
    }
    async stop(tabId, principalKey, recordingId) {
      const state = this.byTab.get(tabId);
      if (!state || state.principalKey !== principalKey || recordingId !== undefined && state.recordingId !== recordingId)
        throw failure("No owned Chrome recording exists for this tab", "BrowserTargetNotFound");
      await this.finish(state);
      if (this.byTab.get(tabId) !== state || state.cancelled)
        throw failure("Chrome capture was revoked during stop", "BrowserControlInterrupted");
      if (state.stopFailed) {
        await this.release(tabId, state.recordingId);
        throw failure("Chrome could not confirm that screencast capture stopped");
      }
      if (state.frames.length === 0) {
        await this.release(tabId, state.recordingId);
        throw failure("Chrome did not produce any bounded JPEG frames");
      }
      const frames = state.frames.splice(0);
      state.encodedBytes = 0;
      clearTimeout(state.retention);
      this.byTab.delete(tabId);
      return {
        __openforkScreencast: {
          recordingId: state.recordingId,
          tabId: String(tabId),
          format: state.format,
          startedAt: state.startedAt,
          stoppedAt: state.stoppedAt ?? this.now(),
          maxBytes: state.maxBytes,
          frames
        }
      };
    }
    async release(tabId, recordingId) {
      const state = this.byTab.get(tabId);
      if (state && recordingId !== undefined && state.recordingId !== recordingId)
        return;
      if (!state)
        return this.cleanups.get(tabId);
      this.byTab.delete(tabId);
      state.cancelled = true;
      state.frames.length = 0;
      clearTimeout(state.timeout);
      clearTimeout(state.retention);
      const cleanup = this.finish(state);
      this.cleanups.set(tabId, cleanup);
      try {
        await cleanup;
      } finally {
        if (this.cleanups.get(tabId) === cleanup)
          this.cleanups.delete(tabId);
      }
    }
    async releaseAll() {
      await Promise.all([...this.byTab.keys()].map((tabId) => this.release(tabId)));
    }
  }

  // src/background/released-tabs.ts
  var releaseKey = (tabId) => `openfork:human-release:${tabId}`;
  var assignedKey = (tabId) => `openfork:human-reassigned:${tabId}`;
  var EPOCH_KEY = "openfork:human-release:epoch";
  var QUARANTINE_KEY = "openfork:human-release:cold-restart-quarantine";
  var DURABLE_KEY = "openfork:human-release:unresolved-v1";
  var MAX_TOMBSTONES = 2048;

  class ReleasedTabGuard {
    session;
    durable;
    tail = Promise.resolve();
    initialized = false;
    quarantine = false;
    constructor(session, durable) {
      this.session = session;
      this.durable = durable;
    }
    serialize(operation) {
      const next = this.tail.catch(() => {
        return;
      }).then(operation);
      this.tail = next.then(() => {
        return;
      }, () => {
        return;
      });
      return next;
    }
    async tombstones() {
      if (!this.durable)
        return [];
      const stored = (await this.durable.get(DURABLE_KEY))[DURABLE_KEY];
      if (stored === undefined)
        return [];
      if (!Array.isArray(stored) || stored.length > MAX_TOMBSTONES || stored.some((value) => !Number.isSafeInteger(value) || value < 0) || new Set(stored).size !== stored.length) {
        throw new Error("Invalid durable human-release journal");
      }
      return stored;
    }
    async saveTombstones(values) {
      if (!this.durable)
        return;
      if (values.length > MAX_TOMBSTONES)
        throw new Error("Human-release journal capacity exceeded");
      if (values.length)
        await this.durable.set({ [DURABLE_KEY]: values });
      else
        await this.durable.remove(DURABLE_KEY);
    }
    async init() {
      if (this.initialized)
        return;
      if (this.durable) {
        const epoch = (await this.session.get(EPOCH_KEY))[EPOCH_KEY];
        if (epoch !== true) {
          const unresolved = await this.tombstones();
          const all = await this.session.get(null);
          const legacy = Object.entries(all).flatMap(([key, value]) => {
            if (value !== true)
              return [];
            const match = /^openfork:human-release:(\d+)$/.exec(key);
            if (!match)
              return [];
            const id = Number(match[1]);
            return Number.isSafeInteger(id) && id >= 0 ? [id] : [];
          });
          const merged = [...new Set([...unresolved, ...legacy])];
          if (merged.length !== unresolved.length)
            await this.saveTombstones(merged);
          const quarantine = unresolved.length > 0;
          await this.session.set({ [EPOCH_KEY]: true, [QUARANTINE_KEY]: quarantine });
          this.quarantine = quarantine;
        } else {
          const stored = (await this.session.get(QUARANTINE_KEY))[QUARANTINE_KEY];
          if (typeof stored !== "boolean")
            throw new Error("Missing human-release quarantine state");
          this.quarantine = stored;
        }
      }
      this.initialized = true;
    }
    async mark(tabId) {
      await this.serialize(async () => {
        await this.init();
        const key = releaseKey(tabId);
        const old = await this.tombstones();
        if (this.durable && !this.quarantine && !old.includes(tabId))
          await this.saveTombstones([...old, tabId]);
        await this.session.set({ [key]: true, [assignedKey(tabId)]: false });
      });
    }
    async isBlocked(tabId) {
      try {
        return await this.serialize(async () => {
          await this.init();
          const key = releaseKey(tabId);
          if ((await this.session.get(key))[key] === true)
            return true;
          if (!this.quarantine)
            return (await this.tombstones()).includes(tabId);
          return (await this.session.get(assignedKey(tabId)))[assignedKey(tabId)] !== true;
        });
      } catch {
        return true;
      }
    }
    async assign(tabId) {
      await this.serialize(async () => {
        await this.init();
        await this.session.set({ [assignedKey(tabId)]: true });
        await this.session.remove(releaseKey(tabId));
        if (!this.quarantine) {
          await this.saveTombstones((await this.tombstones()).filter((id) => id !== tabId));
        }
      });
    }
    async forget(tabId) {
      await this.serialize(async () => {
        await this.init();
        await this.session.remove(assignedKey(tabId));
        await this.session.remove(releaseKey(tabId));
        if (!this.quarantine) {
          await this.saveTombstones((await this.tombstones()).filter((id) => id !== tabId));
        }
      });
    }
    async clear(tabId) {
      await this.assign(tabId);
    }
  }

  // src/background/agent-tab-groups.ts
  var PREFIX = "agent-tab-group:";
  var FOREGROUND_OPT_IN_KEY = "allowAgentTabForeground";
  var locks = new Map;
  function shortGroupTitle(suggested, url) {
    let fallback = "Browsing";
    try {
      const host = new URL(url).hostname.replace(/^www\./i, "");
      fallback = host.split(".").slice(0, -1).pop() || host || fallback;
    } catch {}
    const title = (typeof suggested === "string" ? suggested : fallback).replace(/[\r\n\t]/g, " ").replace(/\s+/g, " ").trim().slice(0, 18).trim();
    return title || fallback;
  }
  async function mayActivateAgentTab(api, requested) {
    if (requested !== true)
      return false;
    try {
      const values = await api.storage?.local?.get(FOREGROUND_OPT_IN_KEY);
      return values?.[FOREGROUND_OPT_IN_KEY] === true;
    } catch {
      return false;
    }
  }

  class AgentTabGroups {
    api;
    constructor(api) {
      this.api = api;
    }
    async add(tab, principalKey, name, url) {
      if (!Number.isSafeInteger(tab.id) || !Number.isSafeInteger(tab.windowId) || !principalKey || !this.api.tabs?.group || !this.api.tabGroups?.get || !this.api.storage?.session)
        return;
      const key = `${PREFIX}${principalKey}:${tab.windowId}`;
      const predecessor = locks.get(key) ?? Promise.resolve();
      const flight = predecessor.catch(() => {
        return;
      }).then(async () => {
        const saved = await this.api.storage.session.get(key);
        const previous = saved?.[key]?.groupId;
        if (Number.isSafeInteger(previous)) {
          try {
            const existing = await this.api.tabGroups.get(previous);
            if (existing?.windowId === tab.windowId) {
              await this.api.tabs.group({ tabIds: tab.id, groupId: previous });
              const title = shortGroupTitle(name, url);
              if (typeof name === "string" && name.trim() && saved[key]?.title !== title) {
                await this.api.tabGroups.update(previous, { title });
                await this.api.storage.session.set({ [key]: { groupId: previous, title } });
              }
              return;
            }
          } catch {}
        }
        const groupId = await this.api.tabs.group({ tabIds: tab.id });
        const title = shortGroupTitle(name, url);
        await this.api.storage.session.set({ [key]: { groupId, title } });
        await this.api.tabGroups.update(groupId, { title, color: "blue" });
      });
      locks.set(key, flight);
      try {
        await flight;
      } finally {
        if (locks.get(key) === flight)
          locks.delete(key);
      }
    }
  }

  // src/background/sw.ts
  function toError(tag, message, retryable, details) {
    return { tag, message, retryable, ...details ? { details } : {} };
  }
  function restrictedPageErrorBody() {
    return { tag: "BrowserUnsupportedOperation", message: RESTRICTED_PAGE_MESSAGE, retryable: false };
  }
  function toBrokerErrorBody(err) {
    if (err && typeof err.tag === "string" && typeof err.message === "string" && typeof err.retryable === "boolean") {
      if (isRestrictedPageError(err.message))
        return restrictedPageErrorBody();
      const out = { tag: err.tag, message: err.message, retryable: err.retryable };
      if (err.details)
        out.details = err.details;
      if (err.certainty === "dispatched_unconfirmed" || err.certainty === "not_dispatched")
        out.certainty = err.certainty;
      return out;
    }
    if (err instanceof Error) {
      if (isRestrictedPageError(err.message))
        return restrictedPageErrorBody();
      return { tag: "BrowserOperationFailed", message: err.message, retryable: true, details: { stack: err.stack } };
    }
    const text = String(err);
    if (isRestrictedPageError(text))
      return restrictedPageErrorBody();
    return { tag: "BrowserOperationFailed", message: text, retryable: true };
  }
  var debuggerManager = null;
  var nativePort = null;
  var wsFallback = null;
  var activeTabIconController = null;
  var activeVisualRequests = new VisualRequestTracker;
  var snapshotRefs = new SnapshotRefRegistry(chrome.storage?.session);
  var observations = new BrowserObservationCapture;
  var observationSubscriptions = new Map;
  var observationCleanups = new Map;
  var recordings = null;
  var durableReleaseStorage = chrome.storage.local ?? {
    get: async () => {
      throw new Error("Persistent Chrome release storage unavailable");
    },
    set: async () => {
      throw new Error("Persistent Chrome release storage unavailable");
    },
    remove: async () => {
      throw new Error("Persistent Chrome release storage unavailable");
    }
  };
  var releasedTabs = new ReleasedTabGuard(chrome.storage.session, durableReleaseStorage);
  var agentTabGroups = new AgentTabGroups(chrome);
  var pendingRecordingStarts = new Map;
  function getRecordings() {
    recordings ??= new ChromeRecordingCapture(getDebuggerManager());
    return recordings;
  }
  async function releaseObservation(tabId, reason = "user") {
    const existing = observationSubscriptions.get(tabId);
    if (!existing)
      return observationCleanups.get(tabId);
    observationSubscriptions.delete(tabId);
    clearTimeout(existing.timer);
    existing.removeEvent();
    existing.removeDetach();
    if (reason === "disconnected") {
      observations.stop(String(tabId), existing.captureId, "disconnected", existing.principalKey);
    } else if (reason === "tab-closed") {
      observations.clearTab(String(tabId));
    }
    const cleanup = (async () => {
      if (reason !== "disconnected" && debuggerManager?.isAttached(tabId)) {
        for (const domain of existing.domains)
          await debuggerManager.sendCommand(tabId, `${domain}.disable`, {}).catch(() => {
            return;
          });
      }
    })();
    observationCleanups.set(tabId, cleanup);
    try {
      await cleanup;
    } finally {
      if (observationCleanups.get(tabId) === cleanup)
        observationCleanups.delete(tabId);
    }
  }
  var visualRuntime = new VisualRuntimeLoader({
    probe: async (tabId) => {
      try {
        const response = await chrome.tabs.sendMessage(tabId, { type: "opencode:visual-ready" });
        return response?.ready === true && response?.version === 1;
      } catch {
        return false;
      }
    },
    inject: async (tabId) => {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["src/content/visual.bundle.js"],
        world: "ISOLATED"
      });
    }
  });
  function getDebuggerManager() {
    if (!debuggerManager) {
      debuggerManager = new DebuggerManager({
        debuggerApi: chrome.debugger,
        runtime: chrome.runtime,
        log: (msg, meta) => console.debug(`[sw:debugger] ${msg}`, meta ?? "")
      });
    }
    return debuggerManager;
  }
  function getNativePort() {
    if (!nativePort) {
      nativePort = new NativePortV2({
        hostName: NATIVE_HOST_NAME,
        connectNative: (name) => chrome.runtime.connectNative(name),
        onRequest: (request) => {
          handleBrokerRequest(request, "native");
        },
        onAbort: (requestId) => {
          abortBrokerRequest(requestId);
        },
        onDisconnect: (err) => {
          console.warn("[sw:native] disconnected", err);
          recordings?.releaseAll();
          setTimeout(() => {
            try {
              getNativePort().connect();
            } catch {}
          }, 2000);
        },
        log: (msg, meta) => console.debug(`[sw:native] ${msg}`, meta ?? "")
      });
      try {
        nativePort.connect();
      } catch (e) {
        console.warn("[sw:native] initial connect failed", e);
      }
    }
    return nativePort;
  }
  function getActiveTabIconController() {
    if (!activeTabIconController) {
      activeTabIconController = new ActiveTabIconController(chrome.tabs, (message, meta) => {
        console.debug(`[sw:icon] ${message}`, meta ?? "");
      });
    }
    return activeTabIconController;
  }
  async function handleBrokerRequest(raw, source) {
    const startedAt = Date.now();
    let requestId = "";
    let recordingFlight = null;
    try {
      if (!isBrokerRequest(raw)) {
        const resp = { ok: false, requestId: "", elapsedMs: Date.now() - startedAt, error: toError("BrowserOperationFailed", "Invalid BrokerRequest envelope", true) };
        reply(source, resp);
        return;
      }
      const req = raw;
      requestId = req.requestId;
      if (req.operation?.name === "recording_start") {
        const tabId = Number(req.tabId);
        recordingFlight = { tabId: Number.isSafeInteger(tabId) && tabId > 0 ? tabId : null, aborted: false };
        pendingRecordingStarts.set(requestId, recordingFlight);
      }
      const result = await dispatchOperation(req);
      if (recordingFlight?.aborted) {
        const id = result?.recording?.recordingId;
        if (recordingFlight.tabId !== null)
          await recordings?.release(recordingFlight.tabId, id);
        throw Object.assign(new Error("Recording start was aborted by the caller"), {
          tag: "BrowserControlInterrupted",
          retryable: false
        });
      }
      const resp = { ok: true, requestId, result, elapsedMs: Date.now() - startedAt };
      reply(source, resp);
    } catch (err) {
      const resp = { ok: false, requestId, elapsedMs: Date.now() - startedAt, error: toBrokerErrorBody(err) };
      reply(source, resp);
    } finally {
      if (recordingFlight && pendingRecordingStarts.get(requestId) === recordingFlight)
        pendingRecordingStarts.delete(requestId);
    }
  }
  function reply(source, response) {
    if (source === "native") {
      getNativePort().respond(response);
    } else if (source === "ws") {
      wsFallback?.send({ type: "result", response });
    }
  }
  async function dispatchOperation(request) {
    const { tabId: tabIdStr, operation, sessionId } = request;
    const humanControl = request.control?.kind === "user-assignment" && operation.name === "set_tab_owner" && request.sessionId === undefined && request.principal === undefined && tabIdStr === operation.input?.tabId;
    const principal = request.principal ?? (typeof sessionId === "string" ? { kind: "session", sessionId } : null);
    if (!humanControl && (!principal || principal.kind !== "session" && principal.kind !== "external" || principal.kind === "session" && (!principal.sessionId || sessionId && sessionId !== principal.sessionId) || principal.kind === "external" && (!principal.principalId || sessionId !== undefined))) {
      throw Object.assign(new Error("Invalid browser control principal"), { tag: "BrowserPermissionDenied", retryable: false });
    }
    if (request.control !== undefined && !humanControl)
      throw Object.assign(new Error("Human browser controls require the broker's exact tab identity"), {
        tag: "BrowserPermissionDenied",
        retryable: false
      });
    const owner = principal?.kind === "session" ? { kind: "agent", sessionId: principal.sessionId } : principal?.kind === "external" ? { kind: "external", principalId: principal.principalId } : undefined;
    const tabId = tabIdStr ? Number.parseInt(tabIdStr, 10) : await resolveActiveTabId();
    const name = operation.name;
    if (!Number.isFinite(tabId) && name !== "status" && name !== "open") {
      throw Object.assign(new Error(`Invalid tabId ${tabIdStr}`), { tag: "BrowserTabNotFound", retryable: true });
    }
    const input = operation.input ?? {};
    const principalKey = principal?.kind === "session" ? `session:${principal.sessionId}` : principal?.kind === "external" ? `external:${principal.principalId}` : "";
    if (name === "recording_start") {
      const size = input.maxBytes ?? 25 * 1024 * 1024;
      const duration = input.maxDurationMs ?? 60000;
      if (input.includeAudio || input.format && input.format !== "jpeg-sequence" && input.format !== "webm")
        throw Object.assign(new Error("Chrome GIF/audio recording is unsupported"), {
          tag: "BrowserUnsupportedOperation",
          retryable: false
        });
      if (!Number.isSafeInteger(size) || size < 65536 || size > 25 * 1024 * 1024 || !Number.isSafeInteger(duration) || duration < 1000 || duration > 60000)
        throw Object.assign(new Error("Chrome recording resource limits are invalid"), {
          tag: "BrowserOperationFailed",
          retryable: false
        });
    }
    if (isPageContentOperation(name, input))
      await assertNotRestrictedTab(tabId);
    const needsDebugger = operationNeedsDebugger(name, input);
    const dm = needsDebugger ? getDebuggerManager() : debuggerManager;
    if (needsDebugger && !dm.isAttached(tabId)) {
      await dm.attach(tabId);
    }
    switch (name) {
      case "recording_start":
        return getRecordings().start(tabId, principalKey, input);
      case "recording_stop":
        return getRecordings().stop(tabId, principalKey, input.recordingId);
      case "observe": {
        const key = String(tabId);
        const action = input.action;
        if (action === "start") {
          await observationCleanups.get(tabId);
          const previous = observationSubscriptions.get(tabId);
          if (previous) {
            if (observations.status(key, previous.captureId, previous.principalKey)?.active)
              throw Object.assign(new Error("A browser observation is already active on this tab"), {
                tag: "BrowserOperationFailed",
                retryable: false
              });
            await releaseObservation(tabId, "user");
          }
          const captureId = crypto.randomUUID();
          const kind = input.kind ?? "both";
          const observation = observations.start(key, captureId, { kind, maxEvents: input.maxEvents, durationMs: input.durationMs, filter: input.filter }, principalKey);
          const domains = kind === "console" ? ["Runtime", "Log"] : kind === "network" ? ["Network"] : ["Runtime", "Log", "Network"];
          try {
            const removeEvent = dm.onEvent((eventTabId, method, params) => {
              if (eventTabId === tabId)
                observations.accept(key, method, params);
            });
            const removeDetach = dm.onDetach((eventTabId) => {
              if (eventTabId === tabId)
                releaseObservation(tabId, "disconnected");
            });
            const timer = setTimeout(() => {
              if (observationSubscriptions.get(tabId)?.captureId !== captureId)
                return;
              observations.stop(key, captureId, "deadline", principalKey);
              releaseObservation(tabId, "user");
            }, observation.endsAt - observation.startedAt);
            observationSubscriptions.set(tabId, { captureId, principalKey, removeEvent, removeDetach, timer, domains });
            for (const domain of domains)
              await dm.sendCommand(tabId, `${domain}.enable`, {});
            return { observation };
          } catch (error) {
            await releaseObservation(tabId, "user");
            observations.cancel(key, captureId, principalKey);
            throw error;
          }
        }
        const state = observations.status(key, input.captureId, principalKey);
        if (!state)
          throw browserTargetNotFound("Owned browser observation was not found");
        if (!state.active && observationSubscriptions.get(tabId)?.captureId === state.captureId)
          await releaseObservation(tabId, "user");
        if (action === "status")
          return { observation: state };
        if (action === "stop") {
          const stopped = observations.stop(key, state.captureId, "user", principalKey);
          await releaseObservation(tabId, "user");
          return { observation: stopped };
        }
        if (action === "cancel") {
          const cancelled = observations.stop(key, state.captureId, "cancelled", principalKey);
          await releaseObservation(tabId, "user");
          observations.cancel(key, state.captureId, principalKey);
          return { observation: cancelled };
        }
        if (action === "export") {
          const exported = observations.exportHar(key, state.captureId, principalKey);
          if (!exported)
            throw browserInvalidSelector("Stop a network capture before exporting a sanitized HAR");
          return { observation: { ...state, har: exported.har, harBytes: exported.bytes } };
        }
        throw browserInvalidSelector("Unsupported observation action");
      }
      case "status": {
        const [tabs, focusedActiveTabs] = await Promise.all([
          chrome.tabs.query({}),
          chrome.tabs.query({ active: true, lastFocusedWindow: true })
        ]);
        const active = focusedActiveTabs[0] ?? tabs.find((t) => t.active);
        return {
          status: {
            connected: true,
            host: { hostId: "chrome-ext", protocolVersion: 3, hostEpoch: 1 },
            guest: active ? { windowId: String(active.windowId), state: "attached", activeTab: { tabId: String(active.id), url: active.url ?? "", title: active.title ?? "", readyState: active.status === "complete" ? "Success" : "Loading", viewport: { width: active.width ?? 1280, height: active.height ?? 800, dpr: 1, scrollX: 0, scrollY: 0 } } } : undefined,
            appearance: "system",
            recording: recordings?.current() ?? { active: false }
          },
          tabs: tabs.map((t) => ({ tabId: String(t.id), url: t.url ?? "", title: t.title ?? "", active: !!t.active, owner: { kind: "user" }, muted: !!t.mutedInfo?.muted }))
        };
      }
      case "open": {
        const url = input.url;
        if (!url)
          throw Object.assign(new Error("open requires url"), { tag: "BrowserInvalidSelector" });
        let targetTabId = tabIdStr;
        if (targetTabId && !input.newTab && input.claim === true && await releasedTabs.isBlocked(Number.parseInt(targetTabId, 10)))
          throw Object.assign(new Error("Released Chrome tab requires explicit human reassignment"), {
            tag: "BrowserPermissionDenied",
            retryable: false
          });
        if (input.newTab || !tabIdStr) {
          const created = await chrome.tabs.create({ url, active: await mayActivateAgentTab(chrome, input.activate) });
          targetTabId = String(created.id);
          if (chrome.tabGroups) {
            try {
              await agentTabGroups.add(created, principalKey, input.groupName, url);
            } catch {}
          }
        } else {
          await recordings?.release(Number.parseInt(targetTabId, 10));
          await releaseObservation(Number.parseInt(targetTabId, 10), "tab-closed");
          await chrome.tabs.update(Number.parseInt(targetTabId, 10), { url });
        }
        const tab = await chrome.tabs.get(Number.parseInt(targetTabId, 10));
        return { opened: { tabId: targetTabId, url: tab.url ?? url, title: tab.title ?? "", readyState: "Loading", viewport: { width: tab.width ?? 1280, height: tab.height ?? 800, dpr: 1, scrollX: 0, scrollY: 0 }, owner } };
      }
      case "claim": {
        if (await releasedTabs.isBlocked(tabId))
          throw Object.assign(new Error("Released Chrome tab requires explicit human reassignment"), {
            tag: "BrowserPermissionDenied",
            retryable: false
          });
        await recordings?.release(tabId);
        await releaseObservation(tabId, "tab-closed");
        return { claimed: { tabId: String(tabId), owner } };
      }
      case "release": {
        await releasedTabs.mark(tabId);
        await recordings?.release(tabId);
        await releaseObservation(tabId, "tab-closed");
        await debuggerManager?.detach(tabId);
        return { released: { tabId: String(tabId), owner: { kind: "user" } } };
      }
      case "set_tab_owner": {
        const owner = input.owner;
        if (!humanControl || !owner || owner.kind !== "user" && !(owner.kind === "agent" && typeof owner.sessionId === "string" && owner.sessionId.length > 0) && !(owner.kind === "external" && typeof owner.principalId === "string" && owner.principalId.length > 0)) {
          throw Object.assign(new Error("set_tab_owner requires a valid owner"), { tag: "BrowserOperationFailed", retryable: false });
        }
        await recordings?.release(tabId);
        await releaseObservation(tabId, "tab-closed");
        await debuggerManager?.detach(tabId);
        if (owner.kind === "user")
          await releasedTabs.mark(tabId);
        else
          await releasedTabs.assign(tabId);
        return { assigned: { tabId: String(tabId), owner } };
      }
      case "navigate": {
        await snapshotRefs.clear(tabId);
        await recordings?.release(tabId);
        await releaseObservation(tabId, "tab-closed");
        await chrome.tabs.update(tabId, { url: input.url });
        await waitForTabComplete(chrome.tabs, tabId, input.timeoutMs ?? 15000);
        const tab = await chrome.tabs.get(tabId);
        return { navigated: { tabId: String(tabId), url: tab.url ?? input.url, title: tab.title ?? "", readyState: "Success", viewport: { width: tab.width ?? 1280, height: tab.height ?? 800, dpr: 1, scrollX: 0, scrollY: 0 } } };
      }
      case "close": {
        const closeId = input.tabId ? Number.parseInt(input.tabId, 10) : tabId;
        await snapshotRefs.clear(closeId);
        await recordings?.release(closeId);
        await releaseObservation(closeId, "tab-closed");
        try {
          await debuggerManager?.detach(closeId);
        } catch {}
        await chrome.tabs.remove(closeId);
        return { closed: { tabId: String(closeId), wasActive: true, guestsRemaining: 0 } };
      }
      case "snapshot": {
        const frameBefore = await dm.sendCommand(tabId, "Page.getFrameTree", {});
        const documentId = frameBefore?.frameTree?.frame?.loaderId;
        if (typeof documentId !== "string" || !documentId)
          throw Object.assign(new Error("Chrome snapshot cannot bind a stable CDP document identity"), { tag: "BrowserOperationFailed", retryable: true });
        const scan = await evaluatePage(dm, tabId, interactiveElementsScanScript(input.includeHidden === true));
        if (!scan || typeof scan !== "object" || !Array.isArray(scan.elements)) {
          throw Object.assign(new Error("Chrome snapshot scanner returned an invalid result"), { tag: "BrowserOperationFailed", retryable: true });
        }
        const frameAfter = await dm.sendCommand(tabId, "Page.getFrameTree", {});
        if (frameAfter?.frameTree?.frame?.loaderId !== documentId)
          throw Object.assign(new Error("Chrome document navigated during snapshot; resnapshot before acting"), { tag: "BrowserStaleRefError", retryable: false });
        const refState = await snapshotRefs.replace(tabId, scan.elements, documentId);
        const elements = scan.elements.map(({ identity, ...element }) => element);
        let tree = [];
        try {
          const cdpTree = await dm.sendCommand(tabId, "Accessibility.getFullAXTree", {});
          tree = input.format === "text" ? [] : buildA11yTree(cdpTree, Math.min(16, Math.max(1, input.maxDepth ?? 4)), input.includeHidden === true);
        } catch {}
        return {
          snapshot: {
            tabId: String(tabId),
            url: typeof scan.url === "string" ? scan.url : (await chrome.tabs.get(tabId)).url ?? "",
            tree,
            elements,
            text: typeof scan.text === "string" ? scan.text : "",
            truncated: !!scan.truncated,
            count: Number.isFinite(scan.count) ? scan.count : elements.length,
            viewport: scan.viewport ?? { width: 1280, height: 800, dpr: 1, scrollX: 0, scrollY: 0 },
            snapshotVersion: refState.version
          }
        };
      }
      case "screenshot": {
        try {
          await chrome.tabs.sendMessage(tabId, { type: "opencode:hide" });
        } catch {}
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        let result;
        try {
          const res = await dm.sendCommand(tabId, "Page.captureScreenshot", {
            format: input.format ?? "png",
            captureBeyondViewport: !!input.fullPage,
            ...input.quality !== undefined ? { quality: input.quality } : {}
          });
          if (typeof res?.data !== "string" || !res.data) {
            throw Object.assign(new Error("Chrome CDP screenshot returned no image data"), { tag: "BrowserOperationFailed", retryable: true });
          }
          const viewport = await evaluatePage(dm, tabId, "({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio, scrollX, scrollY })").catch(() => ({ width: tab?.width ?? 0, height: tab?.height ?? 0, dpr: 1, scrollX: 0, scrollY: 0 }));
          result = { screenshot: {
            tabId: String(tabId),
            url: tab?.url ?? "",
            title: tab?.title ?? "",
            mime: input.format === "jpeg" ? "image/jpeg" : "image/png",
            data: res.data,
            width: viewport.width,
            height: viewport.height,
            viewport,
            capturedAt: Date.now()
          } };
        } finally {
          try {
            await chrome.tabs.sendMessage(tabId, { type: "opencode:show" });
          } catch {}
        }
        return result;
      }
      case "visual_capture":
      case "visual_diff":
      case "visual_record": {
        const visual = input.__opencodeVisual;
        if (!visual || typeof visual.capability !== "string" || typeof visual.runId !== "string" || !Number.isSafeInteger(visual.maxChunkBytes) || visual.maxChunkBytes < 1) {
          throw Object.assign(new Error("Visual operation is missing its Desktop capability"), { tag: "BrowserOperationFailed", retryable: false });
        }
        if (!activeVisualRequests.tryTrack(request.requestId, tabId)) {
          throw Object.assign(new Error(`A visual operation is already active on tab ${tabId}`), {
            tag: "BrowserOperationFailed",
            retryable: true
          });
        }
        try {
          const target = await resolveVisualTarget(dm, tabId, input.target);
          const options = {
            ...input.stabilize !== undefined ? { stabilize: input.stabilize } : {},
            ...input.waitFor !== undefined ? { waitFor: input.waitFor } : {},
            ...input.waitTimeout !== undefined ? { waitTimeout: input.waitTimeout } : {},
            ...input.settle !== undefined ? { settle: input.settle } : {},
            ...input.settleTimeout !== undefined ? { settleTimeout: input.settleTimeout } : {},
            ...input.scale !== undefined ? { scale: input.scale } : {},
            ...input.svg !== undefined ? { svg: input.svg } : {},
            ...name === "visual_diff" ? {
              diffOptions: {
                ...input.threshold !== undefined ? { threshold: input.threshold } : {},
                ...input.includeAA !== undefined ? { includeAA: input.includeAA } : {},
                ...input.diffMask !== undefined ? { diffMask: input.diffMask } : {}
              },
              regionOptions: {
                ...input.tileSize !== undefined ? { tileSize: input.tileSize } : {},
                ...input.gapTiles !== undefined ? { gapTiles: input.gapTiles } : {},
                ...input.minRegionCssSide !== undefined ? { minRegionCssSide: input.minRegionCssSide } : {},
                ...input.minRegionCssArea !== undefined ? { minRegionCssArea: input.minRegionCssArea } : {},
                ...input.maxRegions !== undefined ? { maxRegions: input.maxRegions } : {}
              }
            } : {},
            ...name === "visual_record" ? {
              ...input.duration !== undefined ? { duration: input.duration } : {},
              ...input.fps !== undefined ? { fps: input.fps } : {},
              ...input.format !== undefined ? { format: input.format } : {},
              ...input.bitrate !== undefined ? { bitrate: input.bitrate } : {},
              filmstripOptions: {
                ...input.filmstripMaxCells !== undefined ? { maxCells: input.filmstripMaxCells } : {},
                ...input.filmstripMaxColumns !== undefined ? { maxColumns: input.filmstripMaxColumns } : {},
                ...input.filmstripMaxWidth !== undefined ? { maxWidth: input.filmstripMaxWidth } : {},
                ...input.filmstripGap !== undefined ? { gap: input.filmstripGap } : {},
                ...input.filmstripBackground !== undefined ? { background: input.filmstripBackground } : {}
              }
            } : {}
          };
          try {
            await chrome.tabs.sendMessage(tabId, { type: "opencode:hide" });
          } catch {}
          await visualRuntime.ensure(tabId);
          const response = await chrome.tabs.sendMessage(tabId, {
            type: "opencode:visual-run",
            command: {
              requestId: request.requestId,
              operation: name === "visual_capture" ? "capture" : name === "visual_diff" ? "diff" : "record",
              name: input.name,
              runId: visual.runId,
              capability: visual.capability,
              maxChunkBytes: visual.maxChunkBytes,
              target,
              redaction: visual.redaction,
              options
            }
          });
          if (!response?.ok) {
            const interruption = await visualInterruptionReason(request.requestId, tabId);
            const lostContext = response == null;
            const interrupted = lostContext || response?.aborted === true || interruption !== undefined;
            throw Object.assign(new Error(response?.error ?? (lostContext ? "Visual browser context disappeared" : "Chrome visual runtime failed")), {
              tag: interrupted ? "BrowserControlInterrupted" : "BrowserOperationFailed",
              retryable: true
            });
          }
          return { visual: response.result };
        } catch (error) {
          const interruption = await visualInterruptionReason(request.requestId, tabId);
          if (interruption) {
            throw Object.assign(new Error(`Visual operation interrupted: ${interruption}`), {
              tag: "BrowserControlInterrupted",
              retryable: true
            });
          }
          throw error;
        } finally {
          activeVisualRequests.untrack(request.requestId);
          try {
            await chrome.tabs.sendMessage(tabId, { type: "opencode:show" });
          } catch {}
        }
      }
      case "click": {
        const target = input.target;
        const coords = await resolveTargetToCoords(dm, tabId, target);
        try {
          await dm.sendCommand(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: coords.x, y: coords.y });
        } catch {}
        try {
          await chrome.tabs.sendMessage(tabId, { type: "opencode:cursor", x: coords.x, y: coords.y, phase: "move", sequence: input.sequence });
        } catch {}
        await new Promise((r) => setTimeout(r, 160));
        try {
          await chrome.tabs.sendMessage(tabId, { type: "opencode:cursor", x: coords.x, y: coords.y, phase: "click", sequence: input.sequence });
        } catch {}
        await new Promise((r) => setTimeout(r, 40));
        const button = input.button ?? "left";
        const clickCount = input.clickCount ?? 1;
        const modifiers = Array.isArray(input.modifiers) ? input.modifiers : [];
        const mask = modifierMask(modifiers);
        let targetExpr;
        if (isRefTarget(target)) {
          const { record } = await requireSnapshotRef(tabId, target);
          targetExpr = `document.querySelector(${JSON.stringify(record.selector)})`;
        } else if (target && typeof target.type === "string") {
          targetExpr = `(${findLocatorExpression(target)})()`;
        }
        const receiptID = crypto.randomUUID().replace(/-/g, "");
        const prepared = await evaluatePage(dm, tabId, prepareClickExpression(coords.x, coords.y, button, receiptID, targetExpr));
        if (prepared?.ok !== true)
          throw browserTargetNotFound(`Click target was not actionable: ${prepared?.reason ?? "unknown"}`);
        try {
          await dm.sendCommand(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x: coords.x, y: coords.y, button, clickCount, modifiers: mask });
          await dm.sendCommand(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x: coords.x, y: coords.y, button, clickCount, modifiers: mask });
          const receipt = await evaluatePage(dm, tabId, finishClickExpression(receiptID));
          if (receipt?.ok !== true)
            throw Object.assign(new Error(`Chrome click event was not observed: ${receipt?.reason ?? "unknown"}`), { tag: "BrowserOperationFailed", retryable: false });
        } finally {
          await evaluatePage(dm, tabId, disposeClickExpression(receiptID)).catch(() => {
            return;
          });
        }
        return { clicked: { target: { kind: "coords", center: coords }, coords, clickCount } };
      }
      case "type": {
        const text = input.text ?? "";
        validateTypingText(text);
        const delayMs = input.delayMs ?? 0;
        if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > 1000 || [...text].length * delayMs > 15000)
          throw browserInvalidSelector("Type delay must be a bounded per-character interval");
        let targetExpr;
        if (input.target) {
          const target = input.target;
          if (isRefTarget(target)) {
            const { record } = await requireSnapshotRef(tabId, target);
            targetExpr = `document.querySelector(${JSON.stringify(record.selector)})`;
          } else if (typeof target.x === "number" && typeof target.y === "number") {
            targetExpr = `document.elementFromPoint(${JSON.stringify(target.x)},${JSON.stringify(target.y)})`;
          } else if (typeof target.type === "string") {
            targetExpr = `(${findLocatorExpression(target)})()`;
          } else {
            throw browserInvalidSelector("Unsupported type target");
          }
        }
        const receiptID = crypto.randomUUID().replace(/-/g, "");
        const prepared = await evaluatePage(dm, tabId, prepareTypingExpression(targetExpr, input.clear === true, receiptID));
        if (prepared?.ok !== true)
          throw browserTargetNotFound(`Chrome type target was not ready: ${prepared?.reason ?? "unknown"}`);
        let outcome;
        try {
          if (await evaluatePage(dm, tabId, typingReceiptAliveExpression(receiptID)) !== true)
            throw browserTargetNotFound("Chrome type target lost focus or document identity");
          if (text.length > 0) {
            const chunks = delayMs > 0 ? [...text] : [text];
            for (const chunk of chunks) {
              await dm.sendCommand(tabId, "Input.insertText", { text: chunk });
              if (delayMs > 0)
                await new Promise((r) => setTimeout(r, delayMs));
            }
          } else if (input.clear === true && prepared.beforeLength > 0) {
            await dm.sendCommand(tabId, "Input.dispatchKeyEvent", {
              type: "keyDown",
              key: "Backspace",
              code: "Backspace",
              windowsVirtualKeyCode: 8,
              nativeVirtualKeyCode: 8
            });
            await dm.sendCommand(tabId, "Input.dispatchKeyEvent", {
              type: "keyUp",
              key: "Backspace",
              code: "Backspace",
              windowsVirtualKeyCode: 8,
              nativeVirtualKeyCode: 8
            });
          }
          outcome = await evaluatePage(dm, tabId, finishTypingExpression(text, input.clear === true, receiptID));
          if (outcome?.ok !== true)
            throw Object.assign(new Error(`Chrome native typing could not be verified: ${outcome?.reason ?? "unknown"}`), {
              tag: "BrowserOperationFailed",
              retryable: false
            });
        } finally {
          await evaluatePage(dm, tabId, disposeTypingExpression(receiptID)).catch(() => {
            return;
          });
        }
        if (input.submit) {
          await dm.sendCommand(tabId, "Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r" });
          await dm.sendCommand(tabId, "Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter" });
        }
        return { typed: { value: text, caret: { selectionStart: outcome.start, selectionEnd: outcome.end }, submitted: !!input.submit } };
      }
      case "press": {
        const sequence = keySequence(input.key);
        let targetExpr;
        if (input.target) {
          const target = input.target;
          if (isRefTarget(target)) {
            const { record } = await requireSnapshotRef(tabId, target);
            targetExpr = `document.querySelector(${JSON.stringify(record.selector)})`;
          } else if (typeof target.x === "number" && typeof target.y === "number") {
            targetExpr = `document.elementFromPoint(${JSON.stringify(target.x)},${JSON.stringify(target.y)})`;
          } else if (typeof target.type === "string") {
            targetExpr = `(${findLocatorExpression(target)})()`;
          } else {
            throw browserInvalidSelector("Unsupported press target");
          }
        }
        const receiptID = crypto.randomUUID().replace(/-/g, "");
        const prepared = await evaluatePage(dm, tabId, prepareKeypressExpression(targetExpr, receiptID));
        if (prepared?.ok !== true)
          throw browserTargetNotFound(`Keyboard target was not focusable: ${prepared?.reason ?? "unknown"}`);
        const base = {
          key: sequence.key,
          code: sequence.code,
          modifiers: sequence.modifiers,
          windowsVirtualKeyCode: sequence.virtualKeyCode,
          nativeVirtualKeyCode: sequence.virtualKeyCode
        };
        try {
          await dm.sendCommand(tabId, "Input.dispatchKeyEvent", {
            ...base,
            type: "keyDown",
            ...sequence.text === undefined ? {} : { text: sequence.text, unmodifiedText: sequence.unmodifiedText }
          });
          await dm.sendCommand(tabId, "Input.dispatchKeyEvent", { ...base, type: "keyUp" });
          const observed = await evaluatePage(dm, tabId, finishKeypressExpression(receiptID, sequence.key, sequence.code, sequence.modifiers));
          if (observed?.ok !== true)
            throw Object.assign(new Error(`Chrome keyboard event was not observed: ${observed?.reason ?? "unknown"}`), {
              tag: "BrowserOperationFailed",
              retryable: false
            });
        } finally {
          await evaluatePage(dm, tabId, disposeKeypressExpression(receiptID)).catch(() => {
            return;
          });
        }
        return { pressed: { key: input.key, repeat: false, modifiers: modifierNames(sequence.modifiers) } };
      }
      case "scroll": {
        let targetExpr;
        if (input.target) {
          const target = input.target;
          if (isRefTarget(target)) {
            const { record } = await requireSnapshotRef(tabId, target);
            targetExpr = `document.querySelector(${JSON.stringify(record.selector)})`;
          } else if (typeof target.x === "number" && typeof target.y === "number") {
            targetExpr = `document.elementFromPoint(${JSON.stringify(target.x)}, ${JSON.stringify(target.y)})`;
          } else if (typeof target.type === "string") {
            targetExpr = `(${findLocatorExpression(target)})()`;
          } else {
            throw browserInvalidSelector("Unsupported scroll target");
          }
        }
        const result = await evaluatePage(dm, tabId, scrollExpression(targetExpr, input));
        if (result?.notFound)
          throw browserTargetNotFound("Explicit scroll target does not exist");
        if (result?.ok !== true || !Number.isFinite(result.scrollX) || !Number.isFinite(result.scrollY) || !result.viewport || !Number.isFinite(result.viewport.scrollX) || !Number.isFinite(result.viewport.scrollY)) {
          throw Object.assign(new Error("Chrome scroll position could not be confirmed"), { tag: "BrowserOperationFailed", retryable: true });
        }
        return { scrolled: { viewport: result.viewport, scrollX: result.scrollX, scrollY: result.scrollY } };
      }
      case "webmcp_list":
      case "webmcp_call": {
        if (!chrome.scripting?.executeScript)
          throw Object.assign(new Error("Chrome scripting MAIN world is unavailable"), {
            tag: "BrowserUnsupportedOperation",
            retryable: false
          });
        const call = name === "webmcp_call" ? { name: input.name, signature: input.signature, input: input.input } : null;
        try {
          webMcpExpression(call);
        } catch (error) {
          throw Object.assign(new Error(error instanceof Error ? error.message : "Invalid WebMCP input"), {
            tag: "BrowserOperationFailed",
            retryable: false
          });
        }
        if (call) {
          const [main] = await chrome.scripting.executeScript({
            target: { tabId, frameIds: [0] },
            world: "ISOLATED",
            func: () => true
          });
          if (!main || main.frameId !== 0 || typeof main.documentId !== "string" || input.documentId !== main.documentId)
            throw Object.assign(new Error("WebMCP page has navigated since tool discovery; list again before invoking."), {
              tag: "BrowserControlInterrupted",
              retryable: false
            });
        }
        let injections;
        try {
          injections = await chrome.scripting.executeScript({
            target: call ? { tabId, documentIds: [input.documentId] } : { tabId, frameIds: [0] },
            world: "MAIN",
            func: inPageWebMcp,
            args: [call],
            injectImmediately: true
          });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw Object.assign(new Error(call ? "WebMCP invocation was interrupted or the page navigated; the action may already have executed. Inspect before retrying. " + detail : "WebMCP discovery failed: " + detail), {
            tag: call ? "BrowserControlInterrupted" : "BrowserOperationFailed",
            retryable: !call,
            ...call ? { certainty: "dispatched_unconfirmed" } : {}
          });
        }
        const [receipt] = injections ?? [];
        if (!receipt || receipt.frameId !== 0 || typeof receipt.documentId !== "string" || !receipt.documentId || call && receipt.documentId !== input.documentId)
          throw Object.assign(new Error("WebMCP document changed during execution; action may have executed. Inspect before retrying."), {
            tag: "BrowserControlInterrupted",
            retryable: false,
            ...call ? { certainty: "dispatched_unconfirmed" } : {}
          });
        const value = receipt.result;
        if (!value || typeof value !== "object" || typeof value.supported !== "boolean")
          throw Object.assign(new Error("WebMCP returned an invalid registry response; a tool may have executed."), {
            tag: "BrowserOperationFailed",
            retryable: false,
            ...call ? { certainty: "dispatched_unconfirmed" } : {}
          });
        return { webmcp: { ...value, tabId: String(tabId), documentId: receipt.documentId } };
      }
      case "evaluate": {
        const expression = evaluationExpression(input.script, input.args);
        const res = await dm.sendCommand(tabId, "Runtime.evaluate", { expression, awaitPromise: input.awaitPromise ?? true, returnByValue: true });
        if (res?.exceptionDetails) {
          const detail = res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "Runtime.evaluate failed";
          throw Object.assign(new Error(String(detail)), { tag: "BrowserOperationFailed", retryable: true });
        }
        if (res?.result?.unserializableValue || res?.result?.objectId) {
          throw Object.assign(new Error("Chrome evaluation returned a non-serializable remote value"), { tag: "BrowserOperationFailed", retryable: false });
        }
        return { evaluated: boundedEvaluation(res?.result?.value, input.maxResultBytes) };
      }
      case "react_inspect": {
        const coords = await resolveTargetToCoords(dm, tabId, input.target);
        const find = `() => document.elementFromPoint(${JSON.stringify(coords.x)}, ${JSON.stringify(coords.y)})`;
        const result = await evaluatePage(dm, tabId, reactInspectScript(find));
        if (result && typeof result === "object" && typeof result.error === "string") {
          throw Object.assign(new Error(result.error), { tag: "BrowserTargetNotFound", retryable: true });
        }
        if (!result)
          throw browserTargetNotFound();
        return {
          inspected: {
            tabId: String(tabId),
            hasReact: !!result.hasReact,
            component: result.component,
            ancestors: Array.isArray(result.ancestors) ? result.ancestors : []
          }
        };
      }
      case "profiler_start": {
        const present = await evaluatePage(dm, tabId, reactPresentScript());
        if (!present) {
          throw Object.assign(new Error("The page is not a React application"), { tag: "BrowserNotAReactAppError", retryable: false });
        }
        const devtools = await evaluatePage(dm, tabId, reactDevtoolsStatusScript());
        if (!devtools?.connected) {
          throw Object.assign(new Error("No React DevTools renderer is connected to this page. Enable the React Developer Tools extension for this site and reload the page before profiling."), { tag: "BrowserOperationFailed", retryable: false, details: { reactDevtools: devtools } });
        }
        const started = await evaluatePage(dm, tabId, profilerStartScript(input.component));
        if (started?.noDevtools) {
          throw Object.assign(new Error("React DevTools disconnected before profiling could start. Reload the page and retry."), { tag: "BrowserOperationFailed", retryable: false });
        }
        const snapshot = await snapshotRefs.get(tabId);
        return { started: { snapshotVersion: snapshot?.version ?? 0 } };
      }
      case "profiler_stop": {
        const result = await evaluatePage(dm, tabId, profilerStopScript());
        if (result?.noReact) {
          const present = await evaluatePage(dm, tabId, reactPresentScript()).catch(() => false);
          if (!present)
            throw Object.assign(new Error("The page is not a React application"), { tag: "BrowserNotAReactAppError", retryable: false });
          return { profiled: { commits: 0, windowMs: 0, topRenders: [], truncated: false } };
        }
        const topRenders = Array.isArray(result?.topRenders) ? result.topRenders.slice(0, 100) : [];
        return {
          profiled: {
            commits: Number.isFinite(result?.commits) ? result.commits : 0,
            windowMs: Number.isFinite(result?.windowMs) ? result.windowMs : 0,
            topRenders,
            propsDiff: result?.propsDiff,
            truncated: result?.truncated === true
          }
        };
      }
      case "wait_for": {
        if (!input.condition && !input.target)
          throw browserInvalidSelector("wait_for requires a condition or target");
        const timeout = Math.max(1, Math.min(input.timeoutMs ?? 1e4, 60000));
        if (input.condition?.type === "url" && !input.target) {
          const tab = await waitForUrl(chrome.tabs, tabId, input.condition.pattern, timeout);
          if (tab)
            return { waited: { condition: input.condition, satisfied: true, at: { time: Date.now(), url: tab.url ?? "", title: tab.title ?? "" } } };
        } else {
          let targetExpr;
          if (input.target) {
            const target = input.target;
            if (isRefTarget(target)) {
              const { record } = await requireSnapshotRef(tabId, target);
              targetExpr = `document.querySelector(${JSON.stringify(record.selector)})`;
            } else if (typeof target.x === "number" && typeof target.y === "number") {
              if (input.state === "detached")
                throw browserInvalidSelector("Coordinate targets cannot wait for detached state");
              targetExpr = `document.elementFromPoint(${JSON.stringify(target.x)},${JSON.stringify(target.y)})`;
            } else if (typeof target.type === "string") {
              targetExpr = `(${findLocatorExpression(target)})()`;
            } else {
              throw browserInvalidSelector("Unsupported wait target");
            }
          }
          const expression = waitPredicateExpression(input.condition, targetExpr, input.state);
          const deadline = Date.now() + timeout;
          do {
            const result = await evaluatePage(dm, tabId, expression);
            if (result?.satisfied === true) {
              const tab = await chrome.tabs.get(tabId);
              return { waited: {
                ...input.condition ? { condition: input.condition } : {},
                satisfied: true,
                at: { time: Date.now(), url: tab.url ?? "", title: tab.title ?? "" }
              } };
            }
            await new Promise((r) => setTimeout(r, 100));
          } while (Date.now() < deadline);
        }
        throw Object.assign(new Error("wait_for condition was not satisfied before timeout"), { tag: "BrowserTimeout", retryable: true });
      }
      case "highlight":
      case "annotate": {
        const targets = input.targets ?? (input.target ? [{ target: input.target }] : []);
        for (const t of targets) {
          const coords = await resolveTargetToCoords(dm, tabId, t.target);
          try {
            await chrome.tabs.sendMessage(tabId, { type: "opencode:highlight", rect: { x: coords.x - 20, y: coords.y - 10, width: 40, height: 20 }, label: t.label, tone: t.tone });
          } catch {}
        }
        if (input.clear)
          try {
            await chrome.tabs.sendMessage(tabId, { type: "opencode:clear" });
          } catch {}
        const at = { time: Date.now() };
        if (name === "highlight") {
          const coords = await resolveTargetToCoords(dm, tabId, input.target);
          return { highlighted: { target: { kind: "coords", center: coords }, at } };
        }
        return { annotated: { tabId: String(tabId), count: targets.length, cleared: !!input.clear, at } };
      }
      case "query": {
        const maxResults = Math.min(200, Math.max(1, input.maxResults ?? 20));
        const result = await evaluatePage(dm, tabId, queryElementsScript(input.target, maxResults));
        if (!result || !Array.isArray(result.matches) || !Number.isFinite(result.count)) {
          throw Object.assign(new Error("Chrome query returned an invalid result"), { tag: "BrowserOperationFailed", retryable: true });
        }
        return { queried: {
          tabId: String(tabId),
          url: (await chrome.tabs.get(tabId)).url ?? "",
          matches: result.matches,
          count: result.count,
          truncated: result.truncated === true
        } };
      }
      case "resize": {
        await dm.sendCommand(tabId, "Emulation.setDeviceMetricsOverride", { width: input.width, height: input.height, deviceScaleFactor: input.deviceScaleFactor ?? 1, mobile: false });
        return { resized: { width: input.width, height: input.height, dpr: input.deviceScaleFactor ?? 1, actualWidth: input.width, actualHeight: input.height } };
      }
      case "set_appearance": {
        const scheme = input.appearance === "dark" ? "dark" : input.appearance === "light" ? "light" : "no-preference";
        try {
          await dm.sendCommand(tabId, "Emulation.setEmulatedMedia", { media: "prefers-color-scheme", features: [{ name: "prefers-color-scheme", value: scheme }] });
        } catch {}
        return { appearance: input.appearance, effective: scheme === "dark" ? "dark" : "light" };
      }
      default:
        throw Object.assign(new Error(`Unsupported operation ${name} in extension lane`), { tag: "BrowserUnsupportedOperation", retryable: false });
    }
  }
  async function resolveTargetToCoords(dm, tabId, target) {
    if (!target)
      throw browserTargetNotFound("A browser element target is required");
    if (isRefTarget(target)) {
      const { record } = await requireSnapshotRef(tabId, target);
      return { x: record.x, y: record.y };
    }
    if (typeof target.x === "number" && typeof target.y === "number") {
      return { x: Math.round(target.x), y: Math.round(target.y) };
    }
    const resolved = await resolveLiveTarget(dm, tabId, target);
    return resolved.center;
  }
  async function resolveVisualTarget(dm, tabId, target) {
    if (!target || target.kind === "document")
      return;
    if (target.kind === "css") {
      if (typeof target.selector !== "string" || !target.selector)
        throw browserInvalidSelector("visual target requires a non-empty CSS selector");
      return target.selector;
    }
    if (target.kind !== "element" || !target.target)
      throw browserInvalidSelector("Unsupported visual target");
    const elementTarget = target.target;
    if (isRefTarget(elementTarget)) {
      const { record } = await requireSnapshotRef(tabId, elementTarget);
      return record.selector;
    }
    const manager = dm ?? getDebuggerManager();
    if (!manager.isAttached(tabId))
      await manager.attach(tabId);
    const resolved = await resolveLiveTarget(manager, tabId, elementTarget);
    if (typeof resolved.selector?.value !== "string" || !resolved.selector.value) {
      throw browserTargetNotFound("Visual target could not be converted to a stable selector");
    }
    return resolved.selector.value;
  }
  async function resolveLiveTarget(dm, tabId, target) {
    const value = await evaluatePage(dm, tabId, resolveElementScript(target, false));
    if (value && typeof value === "object" && typeof value.error === "string")
      throw browserInvalidSelector(value.error);
    if (!value || typeof value !== "object" || !value.center)
      throw browserTargetNotFound();
    return value;
  }
  async function requireSnapshotRef(tabId, target) {
    const state = await snapshotRefs.get(tabId);
    const expected = state?.version ?? 0;
    if (!state || target.snapshotVersion !== state.version || !state.refs[target.ref]) {
      const error = new Error(`Snapshot ref "${target.ref}" is stale (bound to snapshot ${target.snapshotVersion}, current snapshot ${expected}). Re-run browser snapshot and use the new ref.`);
      Object.assign(error, {
        tag: "BrowserStaleRefError",
        retryable: false,
        details: { ref: target.ref, expectedSnapshot: expected, actualSnapshot: target.snapshotVersion }
      });
      throw error;
    }
    const dm = getDebuggerManager();
    if (!dm.isAttached(tabId))
      await dm.attach(tabId);
    const frame = await dm.sendCommand(tabId, "Page.getFrameTree", {});
    if (!state.documentId || frame?.frameTree?.frame?.loaderId !== state.documentId)
      throw Object.assign(new Error(`Snapshot ref "${target.ref}" belongs to another Chrome document; capture a new snapshot`), {
        tag: "BrowserStaleRefError",
        retryable: false
      });
    const record = state.refs[target.ref];
    const resolved = await evaluatePage(dm, tabId, `(() => {
    const matches = document.querySelectorAll(${JSON.stringify(record.selector)});
    if (matches.length !== 1) return { valid: false };
    const el = matches[0];
    if (!el.isConnected) return { valid: false };
    const rect = el.getBoundingClientRect();
    const ids = window.__openfork_snapshot_identity_v1;
    const identity = ids?.document === document ? ids.map?.get(el) : undefined;
    return { valid: true, identity: identity ?? null, x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
  })()`);
    if (resolved?.valid !== true || !Number.isFinite(resolved.x) || !Number.isFinite(resolved.y) || resolved.identity !== record.identity || Math.abs(resolved.x - record.x) > 8 || Math.abs(resolved.y - record.y) > 8)
      throw Object.assign(new Error(`Snapshot ref "${target.ref}" no longer matches a unique element at its observed position`), {
        tag: "BrowserStaleRefError",
        retryable: false
      });
    return { state, record: state.refs[target.ref] };
  }
  async function evaluatePage(dm, tabId, expression, userGesture = false) {
    const response = await dm.sendCommand(tabId, "Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      ...userGesture ? { userGesture: true } : {}
    });
    if (response?.exceptionDetails) {
      const detail = response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? "Runtime.evaluate failed";
      throw Object.assign(new Error(String(detail)), { tag: "BrowserOperationFailed", retryable: true });
    }
    return response?.result?.value;
  }
  function isRefTarget(target) {
    return !!target && typeof target.ref === "string" && typeof target.snapshotVersion === "number";
  }
  function browserInvalidSelector(message) {
    return Object.assign(new Error(message), { tag: "BrowserInvalidSelector", retryable: false });
  }
  function browserTargetNotFound(message = "Browser target was not found") {
    return Object.assign(new Error(message), { tag: "BrowserTargetNotFound", retryable: true });
  }
  async function assertNotRestrictedTab(tabId) {
    if (!Number.isFinite(tabId))
      return;
    let url;
    try {
      const tab = await chrome.tabs.get(tabId);
      url = tab?.url;
    } catch {
      return;
    }
    if (isRestrictedTabUrl(url))
      throw Object.assign(new Error(RESTRICTED_PAGE_MESSAGE), {
        tag: "BrowserUnsupportedOperation",
        retryable: false
      });
  }
  async function resolveActiveTabId() {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return active?.id ?? null;
  }
  async function abortBrokerRequest(requestId) {
    const recordingFlight = pendingRecordingStarts.get(requestId);
    if (recordingFlight) {
      recordingFlight.aborted = true;
      if (recordingFlight.tabId !== null)
        await recordings?.release(recordingFlight.tabId);
    }
    const tabId = activeVisualRequests.tabId(requestId);
    if (tabId !== undefined) {
      activeVisualRequests.interrupt(requestId, "caller-abort");
      try {
        await chrome.tabs.sendMessage(tabId, { type: "opencode:visual-abort", requestId });
      } catch {}
    }
    console.debug("[sw:native] abort", {
      requestId,
      visual: tabId !== undefined,
      recording: !!recordingFlight
    });
  }
  async function abortVisualTab(tabId, reason) {
    const count = await abortVisualRequestsForTab(activeVisualRequests, tabId, reason, async (targetTabId, requestId) => {
      await chrome.tabs.sendMessage(targetTabId, { type: "opencode:visual-abort", requestId });
    });
    if (count > 0)
      console.debug("[sw:visual] tab lifecycle abort", { tabId, reason, count });
  }
  async function visualInterruptionReason(requestId, tabId) {
    const tracked = activeVisualRequests.interruption(requestId);
    if (tracked)
      return tracked;
    try {
      await chrome.tabs.get(tabId);
      return;
    } catch {
      activeVisualRequests.interrupt(requestId, "tab-removed");
      return "tab-removed";
    }
  }
  chrome.runtime.onInstalled.addListener(() => {
    console.log("[sw] installed", chrome.runtime.getManifest().version);
    try {
      getNativePort().connect();
    } catch {}
  });
  chrome.runtime.onStartup.addListener(() => {
    try {
      getNativePort().connect();
    } catch {}
  });
  try {
    getNativePort().connect();
  } catch {}
  getActiveTabIconController().start();
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.status !== "loading" && typeof changeInfo.url !== "string")
      return;
    snapshotRefs.clear(tabId).catch(() => {
      return;
    });
    recordings?.release(tabId);
    releaseObservation(tabId, "tab-closed");
    abortVisualTab(tabId, "navigation");
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    snapshotRefs.clear(tabId).catch(() => {
      return;
    });
    recordings?.release(tabId);
    releasedTabs.forget(tabId).catch(() => {
      return;
    });
    releaseObservation(tabId, "tab-closed");
    abortVisualTab(tabId, "tab-removed");
  });
  if (chrome.runtime.onConnectNative) {}
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    const m = msg;
    if (!m || typeof m !== "object")
      return;
    if (m.type === "opencode:request" && m.request) {
      sendResponse({ ok: false, error: toError("BrowserPermissionDenied", "Browser control requires the authenticated native messaging relay", false) });
      return false;
    }
    if (m.type === "opencode:visual-rpc" && m.request) {
      if (sender.id !== chrome.runtime.id || typeof sender.tab?.id !== "number") {
        sendResponse({ ok: false, id: m.request?.id ?? "", error: { code: "VISUAL_SCOPE_VIOLATION", message: "Untrusted visual RPC sender" } });
        return false;
      }
      getNativePort().artifactRpc(m.request, 30000).then((response) => sendResponse(response), (error) => sendResponse({ ok: false, id: m.request?.id ?? "", error: { code: "VISUAL_HOST_UNAVAILABLE", message: String(error) } }));
      return true;
    }
    if (m.type === "opencode:visual-wait" && typeof m.requestId === "string") {
      const tabId = sender.tab?.id;
      const durationMs = Number(m.durationMs);
      if (sender.id !== chrome.runtime.id || typeof tabId !== "number" || activeVisualRequests.tabId(m.requestId) !== tabId || !Number.isFinite(durationMs) || durationMs < 0 || durationMs > 1000) {
        sendResponse({ ok: false, error: "Invalid visual frame-clock request" });
        return false;
      }
      setTimeout(() => sendResponse({ ok: true }), durationMs);
      return true;
    }
    if (m.type === "opencode:abort" && m.requestId) {
      abortBrokerRequest(String(m.requestId)).then(() => sendResponse({ ok: true, aborted: true }), (error) => sendResponse({ ok: false, aborted: false, error: String(error) }));
      return true;
    }
    if (m.type === "opencode:ping") {
      sendResponse({ pong: true, extensionId: chrome.runtime.id, version: chrome.runtime.getManifest().version });
      return false;
    }
  });
  chrome.runtime.onMessageExternal.addListener((msg, sender, sendResponse) => {
    if (msg?.type === "opencode:request" && msg.request) {
      sendResponse({ ok: false, error: toError("BrowserPermissionDenied", "Authenticated native messaging is required for browser control", false) });
      return false;
    }
    if (msg?.type === "opencode:health") {
      sendResponse({ ok: true, extensionId: chrome.runtime.id, version: chrome.runtime.getManifest().version });
      return false;
    }
  });
})();
