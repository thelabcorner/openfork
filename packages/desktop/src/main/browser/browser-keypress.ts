/**
 * Per-operation page-context receipt for keyboard delivery. The CDP command's
 * successful transport does not prove that the intended page handled the key.
 * Observe a matching browser-trusted keydown before returning "pressed".
 */
export const prepareKeypressExpression = (
  targetExpression: string | undefined,
  receiptID: string,
): string => {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(receiptID)) throw new Error("Invalid keyboard receipt identity")
  const receipt = JSON.stringify(`__openfork_key_receipt_${receiptID}`)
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
  })()`
}

export const finishKeypressExpression = (
  receiptID: string,
  key: string,
  code: string,
  modifiers: number,
): string => {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(receiptID)) throw new Error("Invalid keyboard receipt identity")
  const receipt = JSON.stringify(`__openfork_key_receipt_${receiptID}`)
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
  })()`
}

export const disposeKeypressExpression = (receiptID: string): string => {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(receiptID)) throw new Error("Invalid keyboard receipt identity")
  const receipt = JSON.stringify(`__openfork_key_receipt_${receiptID}`)
  return `(() => {
    const receipt = window[${receipt}];
    if (!receipt) return false;
    delete window[${receipt}];
    receipt.document.removeEventListener("keydown", receipt.handler, true);
    return true;
  })()`
}
