/**
 * Browser-only, pure script builders for verified native CDP text insertion.
 *
 * No user text or preexisting field values are read back into the host.
 * A short-lived per-request receipt tracks browser input events in the page;
 * every result is independently checked after Input.insertText/key dispatch.
 */
export const MAX_BROWSER_TYPE_BYTES = 64_000

export const validateTypingText = (text: string): void => {
  if (typeof text !== "string") throw new Error("Typing requires a text string")
  if (new TextEncoder().encode(text).byteLength > MAX_BROWSER_TYPE_BYTES)
    throw new Error("Typing exceeds the 64000-byte input limit")
}

export const prepareTypingExpression = (
  targetExpression: string | undefined,
  clear: boolean,
  receiptID: string,
): string => {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(receiptID)) throw new Error("Invalid typing receipt identity")
  const target = targetExpression ?? "document.activeElement"
  const receipt = JSON.stringify(`__openfork_type_receipt_${receiptID}`)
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
  })()`
}

export const typingReceiptAliveExpression = (receiptID: string): string => {
  const receipt = JSON.stringify(`__openfork_type_receipt_${receiptID}`)
  return `(() => { const r = window[${receipt}]; return !!r && r.topDocument === document &&
    r.document === r.el.ownerDocument && r.document.activeElement === r.el && r.el.isConnected; })()`
}

export const finishTypingExpression = (
  text: string,
  clear: boolean,
  receiptID: string,
): string => {
  validateTypingText(text)
  const receipt = JSON.stringify(`__openfork_type_receipt_${receiptID}`)
  const expected = JSON.stringify(text)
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
  })()`
}

export const disposeTypingExpression = (receiptID: string): string => {
  const receipt = JSON.stringify(`__openfork_type_receipt_${receiptID}`)
  return `(() => { const r = window[${receipt}]; if (!r) return false; delete window[${receipt}]; r.el?.removeEventListener("input", r.handler, true); return true; })()`
}
