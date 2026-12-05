/**
 * Shared, page-context scroll implementation for Chrome and Electron CDP.
 * The target expression must resolve an explicit, authorized tab-local element.
 * Return measured positions rather than treating command delivery as success.
 */
export const scrollExpression = (
  targetExpression: string | undefined,
  input: { delta?: { x?: number; y?: number }; to?: "top" | "bottom" | "start" | "end" },
): string => {
  if (!input?.delta && !input?.to) throw new Error("Scroll requires delta or to")
  const dx = input.delta?.x ?? 0
  const dy = input.delta?.y ?? 0
  if (![dx, dy].every((value) => Number.isFinite(value) && Math.abs(value) <= 50000))
    throw new Error("Scroll delta must be finite and within 50000 CSS pixels")
  const mode = input.to ?? "delta"
  if (!["delta", "top", "bottom", "start", "end"].includes(mode))
    throw new Error("Unsupported scroll destination")
  if ((mode === "start" || mode === "end") && !targetExpression)
    throw new Error("Scroll start/end requires an explicit target; use top/bottom for the page")
  const target = targetExpression ?? "null"
  return `(() => {
    const wanted = ${target};
    if (${targetExpression ? "true" : "false"} && (!wanted || wanted.isConnected !== true))
      return { notFound: true };
    const scrollable = (element) => {
      const style = getComputedStyle(element);
      const vertical = element.scrollHeight > element.clientHeight &&
        /^(auto|scroll|overlay|hidden)$/.test(style.overflowY);
      const horizontal = element.scrollWidth > element.clientWidth &&
        /^(auto|scroll|overlay|hidden)$/.test(style.overflowX);
      return vertical || horizontal;
    };
    const page = document.scrollingElement || document.documentElement || document.body;
    if (!page) return { notScrollable: true };
    let scroller = page;
    if (wanted) {
      let node = wanted;
      while (node && node !== document.documentElement && node !== document.body) {
        if (scrollable(node)) { scroller = node; break; }
        node = node.parentElement;
      }
      if (scroller === page && wanted !== document.documentElement && wanted !== document.body)
        return { notScrollable: true };
    }
    const currentLeft = scroller.scrollLeft;
    const currentTop = scroller.scrollTop;
    if (${JSON.stringify(mode)} === "delta") {
      scroller.scrollLeft = currentLeft + ${dx};
      scroller.scrollTop = currentTop + ${dy};
    } else {
      const maxLeft = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
      const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const left = ${JSON.stringify(mode)} === "start" ? 0 :
        ${JSON.stringify(mode)} === "end" ? maxLeft : currentLeft;
      const top = ${JSON.stringify(mode)} === "top" || ${JSON.stringify(mode)} === "start" ? 0 :
        ${JSON.stringify(mode)} === "bottom" || ${JSON.stringify(mode)} === "end" ? maxTop : currentTop;
      scroller.scrollLeft = left;
      scroller.scrollTop = top;
    }
    const viewport = { width: innerWidth, height: innerHeight, dpr: devicePixelRatio, scrollX: page.scrollLeft, scrollY: page.scrollTop };
    return { ok: true, viewport, scrollX: scroller.scrollLeft, scrollY: scroller.scrollTop };
  })()`
}
