/**
 * Browser-only CDP mouse receipt: distinguish successful command delivery
 * from a trusted click/auxclick/contextmenu observed at the actual target.
 * This intentionally does not claim that the application's business action
 * succeeded. A caller must still verify the postcondition separately.
 */
export function prepareClickExpression(
  x: number,
  y: number,
  button: "left" | "middle" | "right",
  receiptID: string,
  targetExpression?: string,
): string {
  if (![x, y].every((value) => Number.isFinite(value) && value >= 0 && value <= 100_000))
    throw new Error("Click coordinates must be finite and bounded")
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(receiptID))
    throw new Error("Invalid click receipt identity")
  const receipt = JSON.stringify(`__openfork_click_receipt_${receiptID}`)
  const eventName = button === "left" ? "click" : button === "middle" ? "auxclick" : "contextmenu"
  const buttonIndex = button === "left" ? 0 : button === "middle" ? 1 : 2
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
  })()`
}

export function finishClickExpression(receiptID: string): string {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(receiptID))
    throw new Error("Invalid click receipt identity")
  const receipt = JSON.stringify(`__openfork_click_receipt_${receiptID}`)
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
  })()`
}

export function disposeClickExpression(receiptID: string): string {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(receiptID))
    throw new Error("Invalid click receipt identity")
  const receipt = JSON.stringify(`__openfork_click_receipt_${receiptID}`)
  return `(() => {
    const name = ${receipt};
    const state = window[name];
    if (!state) return false;
    delete window[name];
    state.document.removeEventListener(state.eventName, state.handler, true);
    return true;
  })()`
}
