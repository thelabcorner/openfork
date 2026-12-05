/**
 * Explicit opt-in Chromium renderer fixture for OpenFork VNext.
 * Starts only a fresh, isolated headless Chrome profile; never attaches to
 * the user's Chrome session or reloads the installed extension/Desktop.
 * Usage: bun script/browser-vnext-chrome-fixture.ts
 */
import { spawn, spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { randomUUID } from "node:crypto"
import { keySequence, modifierMask } from "../packages/desktop/src/main/browser/cdp-input"
import { prepareTypingExpression, typingReceiptAliveExpression, finishTypingExpression } from "../packages/desktop/src/main/browser/browser-typing"
import { scrollExpression } from "../packages/desktop/src/main/browser/browser-scroll"
import { waitPredicateExpression } from "../packages/desktop/src/main/browser/browser-wait"
import { evaluationExpression, boundedEvaluation } from "../packages/desktop/src/main/browser/browser-evaluation"
import { prepareKeypressExpression, finishKeypressExpression, disposeKeypressExpression } from "../packages/desktop/src/main/browser/browser-keypress"
import { findLocatorExpression, interactiveElementsScanScript, queryElementsScript, resolveElementScript } from "../packages/desktop/src/main/browser/scripts-resolve"
import { isFreshReference, referenceCheckExpression } from "../packages/desktop/src/main/browser/browser-reference"
import { prepareClickExpression, finishClickExpression } from "../packages/desktop/src/main/browser/browser-click"
import { encodeWebM, supportsOptionalWebM } from "../packages/desktop/src/main/browser/browser-webm"

const chrome = process.env.OPENFORK_CHROME_FIXTURE_BINARY ?? "C:/Program Files/Google/Chrome/Application/chrome.exe"
if (!existsSync(chrome)) throw new Error(`Chrome binary missing: ${chrome}`)
const root = join(tmpdir(), `openfork-vnext-fixture-${randomUUID()}`)
const child = spawn(chrome, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  "--disable-background-networking", "--disable-extensions",
  "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
  `--user-data-dir=${root}`, "about:blank",
], { windowsHide: true, stdio: "ignore" })
let ws: WebSocket | undefined
const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>()
const screencastFrames: Array<{ bytes: number; jpeg: boolean; sessionId: number }> = []
const screencastPayloads: string[] = []
let screencastWebM: { bytes: number; codec: string; width: number; height: number } | undefined
let screencastActive = false
let seq = 0
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const assert = (ok: unknown, message: string): asserts ok => { if (!ok) throw new Error(message) }
const send = (method: string, params: Record<string, unknown> = {}): Promise<any> =>
  new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return reject(new Error("CDP socket is disconnected"))
    const id = ++seq
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
    setTimeout(() => {
      const inFlight = pending.get(id)
      if (!inFlight) return
      pending.delete(id)
      reject(new Error(`CDP ${method} timed out`))
    }, 5000).unref?.()
  })
const evaluate = async (expression: string) => {
  const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
  if (result.exceptionDetails) throw new Error(`Evaluation failed: ${JSON.stringify(result.exceptionDetails)}`)
  return result.result?.value
}
try {
  let port = 0
  const portFile = join(root, "DevToolsActivePort")
  const started = Date.now()
  while (Date.now() - started < 15000) {
    if (child.exitCode !== null) throw new Error(`Isolated Chrome exited: ${child.exitCode}`)
    if (existsSync(portFile)) {
      port = Number(readFileSync(portFile, "utf8").split(/\r?\n/)[0])
      if (Number.isInteger(port) && port > 0) break
    }
    await sleep(100)
  }
  assert(port > 0, "Isolated Chrome never produced a debugging port")
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json() as Array<{ type: string; webSocketDebuggerUrl?: string }>
  const target = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl)
  assert(target?.webSocketDebuggerUrl, "No isolated Chrome page target")
  ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise<void>((resolve, reject) => {
    ws!.onopen = () => resolve()
    ws!.onerror = () => reject(new Error("Isolated Chrome CDP connection failed"))
  })
  ws.onmessage = (event) => {
    const payload = JSON.parse(String(event.data))
    if (payload.method === "Page.screencastFrame" && screencastActive) {
      const frame = payload.params
      if (typeof frame?.data === "string" && Number.isInteger(frame.sessionId)) {
        const bytes = Buffer.from(frame.data, "base64")
        const jpeg = bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 &&
          bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9
        if (screencastFrames.length < 12)
          screencastFrames.push({ bytes: bytes.length, jpeg, sessionId: frame.sessionId })
        if (screencastPayloads.length < 12 && jpeg && bytes.length <= 1024 * 1024)
          screencastPayloads.push(frame.data)
        // CDP page-frame acknowledgements are required to avoid producer stall.
        void send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => undefined)
      }
      return
    }
    if (typeof payload.id !== "number") return
    const request = pending.get(payload.id)
    if (!request) return
    pending.delete(payload.id)
    if (payload.error) request.reject(new Error(JSON.stringify(payload.error)))
    else request.resolve(payload.result)
  }
  await send("Runtime.enable")
  await send("Page.enable")
  const fixture = `<!doctype html><meta charset="utf-8"><title>OpenFork Renderer Fixture</title>
  <style>body{height:2000px}#outer{overflow-y:auto;height:90px;width:200px;border:1px solid}#inner{height:600px}</style>
  <input id="field" value="initial"><button id="button">Press</button>
  <button class="ambiguous-choice">First</button><button class="ambiguous-choice">Second</button>
  <div id="shadow-host"></div><iframe id="scope-frame"></iframe>
  <div id="outer"><div id="inner"><button id="child">Child</button></div></div>
  <script>
    window.events=[];
    const field=document.querySelector('#field');
    field.addEventListener('input',event=>{window.events.push({kind:'input',trusted:event.isTrusted,value:field.value})});
    document.querySelector('#button').addEventListener('click',event=>window.events.push({kind:'click',ctrl:event.ctrlKey,shift:event.shiftKey,trusted:event.isTrusted}));
    document.addEventListener('keydown',event=>window.events.push({kind:'key',key:event.key,ctrl:event.ctrlKey,shift:event.shiftKey,trusted:event.isTrusted}));
    const host=document.querySelector("#shadow-host");
    host.attachShadow({mode:"open"}).innerHTML='<button id="shadow-button">Shadow</button>';
    const frame=document.querySelector("#scope-frame");
    frame.srcdoc='<input id="frame-field" value="inside"><button id="frame-button">Frame</button>';
  </script>`
  await send("Page.navigate", { url: `data:text/html;charset=utf-8,${encodeURIComponent(fixture)}` })
  const deadline = Date.now() + 8000
  while (Date.now() < deadline && await evaluate("document.readyState") !== "complete") await sleep(50)
  assert(await evaluate("document.querySelector('#field')?.value") === "initial", "Fixture document not initialized")

  const receiptID = "isolated1"
  const prepared = await evaluate(prepareTypingExpression('document.querySelector("#field")', true, receiptID))
  assert(prepared?.ok === true, "CDP field preparation failed")
  assert(await evaluate(typingReceiptAliveExpression(receiptID)) === true, "CDP field focus was lost")
  await send("Input.insertText", { text: "new text" })
  const typed = await evaluate(finishTypingExpression("new text", true, receiptID))
  assert(typed?.ok === true && typed?.trustedEvents >= 1, "CDP text did not produce verified trusted native input")
  const actualValue = await evaluate("document.querySelector('#field').value")
  assert(actualValue === "new text", "CDP text did not update actual field value")
  const count = await evaluate("window.events.filter(x => x.kind==='input').length")
  assert(count >= 1, "CDP text did not fire input events")

  const button = await evaluate(`(() => {const r=document.querySelector("#button").getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`)
  const preparedClick = await evaluate(prepareClickExpression(button.x, button.y, "left", "isolatedclick",
    'document.querySelector("#button")'))
  assert(preparedClick?.ok === true, "Explicit browser click was not actionable")
  const mask = modifierMask(["ctrl", "shift"])
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: button.x, y: button.y, button: "left", clickCount: 1, modifiers: mask })
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: button.x, y: button.y, button: "left", clickCount: 1, modifiers: mask })
  const clickReceipt = await evaluate(finishClickExpression("isolatedclick"))
  assert(clickReceipt?.ok === true, "Native click receipt did not observe a trusted page event")
  const clicks = await evaluate("window.events.filter(x => x.kind==='click')")
  assert(clicks.some((x: any) => x.ctrl && x.shift && x.trusted), "CDP click modifiers did not reach trusted DOM click handler")

  const sequence = keySequence("Ctrl+Shift+K")
  const keyBase = { key: sequence.key, code: sequence.code, modifiers: sequence.modifiers,
    windowsVirtualKeyCode: sequence.virtualKeyCode, nativeVirtualKeyCode: sequence.virtualKeyCode }
  const preparedKey = await evaluate(prepareKeypressExpression('document.querySelector("#field")', "isolatedkey"))
  assert(preparedKey?.ok === true, "Explicit keypress target could not be focused")
  await send("Input.dispatchKeyEvent", { ...keyBase, type: "keyDown" })
  await send("Input.dispatchKeyEvent", { ...keyBase, type: "keyUp" })
  const verifiedKey = await evaluate(finishKeypressExpression("isolatedkey", sequence.key, sequence.code, sequence.modifiers))
  assert(verifiedKey?.ok === true, "Keypress did not reach the explicitly focused native target")
  await evaluate(disposeKeypressExpression("isolatedkey"))
  const keys = await evaluate("window.events.filter(x => x.kind==='key')")
  assert(keys.some((x: any) => x.ctrl && x.shift && x.key.toLowerCase() === "k"), "CDP key chord was not observed")

  const scroll = await evaluate(scrollExpression('document.querySelector("#child")', { delta: { y: 120 } }))
  assert(scroll?.ok === true && scroll.scrollY > 0 && scroll.viewport.scrollY === 0,
    "Nested CDP scroll did not modify the child scroller independently")

  const wait = await evaluate(waitPredicateExpression({ type: "selector", selector: { type: "css", value: "#button" } }, undefined, "visible"))
  assert(wait?.satisfied === true, "Visible selector wait predicate failed")
  let ambiguousRejected = false
  try {
    await evaluate(`(${findLocatorExpression({ type: "css", value: ".ambiguous-choice" })})()`)
  } catch (error) {
    ambiguousRejected = String(error).includes("Ambiguous explicit css locator")
  }
  assert(ambiguousRejected, "Ambiguous explicit CSS locator selected an arbitrary first match")
  const unique = await evaluate(`(() => !!(${findLocatorExpression({ type: "css", value: "#button" })})())()`)
  assert(unique === true, "Unique explicit CSS locator was rejected")
  const shadow = await evaluate(`(() => !!(${findLocatorExpression({
    type: "css", value: "#shadow-button", scope: { shadowHosts: ["#shadow-host"] },
  })})())()`)
  assert(shadow, "Explicit open shadow-root scope did not resolve")
  const shadowSelector = { type: "css" as const, value: "#shadow-button",
    scope: { shadowHosts: ["#shadow-host"] } }
  const shadowResolved = await evaluate(resolveElementScript(shadowSelector))
  assert(shadowResolved?.center, "Open shadow button did not produce viewport coordinates")
  await evaluate(`(() => { document.querySelector("#shadow-host").shadowRoot.querySelector("#shadow-button")
    .addEventListener("click", event => window.events.push({kind:"shadow-click", trusted:event.isTrusted})); return true })()`)
  const shadowReceipt = await evaluate(prepareClickExpression(shadowResolved.center.x, shadowResolved.center.y,
    "left", "shadowclick", `(${findLocatorExpression(shadowSelector)})()`))
  assert(shadowReceipt?.ok === true, "Open shadow button was not actionable")
  await send("Input.dispatchMouseEvent", {
    type: "mousePressed", x: shadowResolved.center.x, y: shadowResolved.center.y, button: "left", clickCount: 1,
  })
  await send("Input.dispatchMouseEvent", {
    type: "mouseReleased", x: shadowResolved.center.x, y: shadowResolved.center.y, button: "left", clickCount: 1,
  })
  const shadowClicked = await evaluate(finishClickExpression("shadowclick"))
  assert(shadowClicked?.ok === true &&
    await evaluate("window.events.some(x=>x.kind==='shadow-click'&&x.trusted)"),
    "Open shadow-root click was not delivered as a trusted DOM event")
  const frameSelector = { type: "css" as const, value: "#frame-button", scope: { frame: "#scope-frame" } }
  const frameReady = Date.now() + 5000
  while (Date.now() < frameReady &&
    await evaluate("document.querySelector('#scope-frame').contentDocument?.querySelector('#frame-button')") == null)
    await sleep(30)
  const frameResolved = await evaluate(resolveElementScript(frameSelector))
  assert(frameResolved && Number.isFinite(frameResolved.center?.x) && Number.isFinite(frameResolved.center?.y),
    "Frame scoped locator did not produce top-viewport coordinates")
  const frameBounds = await evaluate(`(() => {const frame=document.querySelector("#scope-frame");const outer=frame.getBoundingClientRect();
    const inner=frame.contentDocument.querySelector("#frame-button").getBoundingClientRect();
    return { x: outer.x+frame.clientLeft+inner.x+inner.width/2,
      y: outer.y+frame.clientTop+inner.y+inner.height/2 };})()`)
  assert(Math.abs(frameResolved.center.x - frameBounds.x) <= 2 && Math.abs(frameResolved.center.y - frameBounds.y) <= 2,
    "Frame locator returned iframe-local coordinates instead of top-level viewport coordinates")
  await evaluate(`(() => {
    document.querySelector("#scope-frame").contentDocument.querySelector("#frame-button")
      .addEventListener("click", event => window.events.push({kind:"frame-click",trusted:event.isTrusted}));
    return true
  })()`)
  const frameClickPrepared = await evaluate(prepareClickExpression(frameResolved.center.x, frameResolved.center.y,
    "left", "frameclick", `(${findLocatorExpression(frameSelector)})()`))
  assert(frameClickPrepared?.ok === true, "Explicit frame button was not actionable")
  await send("Input.dispatchMouseEvent", {
    type: "mousePressed", x: frameResolved.center.x, y: frameResolved.center.y, button: "left", clickCount: 1,
  })
  await send("Input.dispatchMouseEvent", {
    type: "mouseReleased", x: frameResolved.center.x, y: frameResolved.center.y, button: "left", clickCount: 1,
  })
  const frameClicked = await evaluate(finishClickExpression("frameclick"))
  assert(frameClicked?.ok === true &&
    await evaluate("window.events.some(x=>x.kind==='frame-click'&&x.trusted)"),
    "Same-origin iframe click was not delivered as a trusted DOM event")
  const frameField = { type: "css" as const, value: "#frame-field", scope: { frame: "#scope-frame" } }
  const frameTypePrepared = await evaluate(prepareTypingExpression(
    `(${findLocatorExpression(frameField)})()`, true, "frametype"))
  assert(frameTypePrepared?.ok === true, "Same-origin iframe input could not be focused")
  await send("Input.insertText", { text: "frame-edited" })
  const frameTyped = await evaluate(finishTypingExpression("frame-edited", true, "frametype"))
  assert(frameTyped?.ok === true && frameTyped.trustedEvents > 0 &&
    await evaluate("document.querySelector('#scope-frame').contentDocument.querySelector('#frame-field').value") === "frame-edited",
    "Same-origin iframe native typing did not produce a trusted input event and actual field update")
  const frameKeyPrepared = await evaluate(prepareKeypressExpression(
    `(${findLocatorExpression(frameField)})()`, "framekey"))
  assert(frameKeyPrepared?.ok === true, "Same-origin iframe keyboard control could not be focused")
  await send("Input.dispatchKeyEvent", { ...keyBase, type: "keyDown" })
  await send("Input.dispatchKeyEvent", { ...keyBase, type: "keyUp" })
  assert((await evaluate(finishKeypressExpression("framekey",
    sequence.key, sequence.code, sequence.modifiers)))?.ok === true,
    "Same-origin iframe did not receive trusted keyboard chord")
  await evaluate(`(() => {
    const doc = document.querySelector("#scope-frame").contentDocument;
    const bounds = doc.querySelector("#frame-button").getBoundingClientRect();
    const cover = doc.createElement("div");
    cover.id = "intercept-click";
    cover.style.cssText = 'position:fixed;z-index:99999;background:rgba(0,0,0,.5);left:' + bounds.left +
      'px;top:' + bounds.top + 'px;width:' + bounds.width + 'px;height:' + bounds.height + 'px';
    doc.body.appendChild(cover);
    return true;
  })()`)
  const blockedFrameClick = await evaluate(prepareClickExpression(frameResolved.center.x, frameResolved.center.y,
    "left", "blockedframe", `(${findLocatorExpression(frameSelector)})()`))
  assert(blockedFrameClick?.ok === false && blockedFrameClick?.reason === "inner-pointer-intercepted",
    "A covering iframe-local overlay must be rejected before dispatching a wrong-target click")
  await evaluate("document.querySelector('#scope-frame').contentDocument.querySelector('#intercept-click').remove()")
  const argResult = await evaluate(evaluationExpression("(a,b)=>a+b", [19, 23]))
  assert(argResult === 42, "Evaluation argument forwarding was wrong")
  assert(boundedEvaluation("é".repeat(60), 32).truncated, "UTF-8 budget rejected neither size nor encoding")
  const snapshot = await evaluate(interactiveElementsScanScript())
  const observed = snapshot.elements.find((el: any) => el.selector?.value === "#button")
  assert(observed?.identity, "Snapshot scanner did not retain bounded DOM object identities")
  const loaderID = (await send("Page.getFrameTree")).frameTree?.frame?.loaderId
  assert(typeof loaderID === "string", "Could not acquire current Chrome document identity")
  const reference = {
    selector: observed.selector.value, x: observed.center.x, y: observed.center.y,
    identity: observed.identity, documentId: loaderID,
  }
  const fresh = await evaluate(referenceCheckExpression("#button"))
  assert(isFreshReference(reference, loaderID, fresh), "Fresh DOM object identity was incorrectly rejected")
  await evaluate(`(() => {const old=document.querySelector("#button");const fresh=old.cloneNode(true);old.replaceWith(fresh);return true})()`)
  const replaced = await evaluate(referenceCheckExpression("#button"))
  assert(replaced?.valid === true && replaced.identity !== observed.identity,
    "React-style node replacement did not generate a distinct observed identity")
  assert(!isFreshReference(reference, loaderID, replaced),
    "A DOM replacement with the same CSS selector must be stale even in the same document")
  const semanticQuery = await evaluate(queryElementsScript({ type: "text", value: "Second", exact: true }, 2))
  assert(semanticQuery.count === 1 && semanticQuery.matches.length === 1,
    "Text query semantics regressed during bounded iterator implementation")
  const framedQuery = await evaluate(queryElementsScript(frameSelector, 5))
  assert(framedQuery.count === 1 && framedQuery.matches.length === 1 &&
    framedQuery.matches[0]?.scope?.frame === "#scope-frame" &&
    Math.abs(framedQuery.matches[0]?.center?.x - frameBounds.x) <= 2,
    "Scoped iframe query returned the wrong document, lost scope, or wrong top-viewport coordinates")
  const shadowQuery = await evaluate(queryElementsScript(shadowSelector, 5))
  assert(shadowQuery.count === 1 && shadowQuery.matches[0]?.scope?.shadowHosts?.[0] === "#shadow-host",
    "Scoped open shadow-root query failed to preserve targeting provenance")
  let inaccessibleScopeRejected = false
  try {
    await evaluate(queryElementsScript({ type: "css", value: "#frame-button",
      scope: { frame: "#does-not-exist" } }, 5))
  } catch (error) {
    inaccessibleScopeRejected = String(error).includes("Scoped frame locator is missing or ambiguous")
  }
  assert(inaccessibleScopeRejected, "Missing scoped frame silently fell back to the top document")
  await evaluate(`(() => {
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < 21000; i++) fragment.appendChild(document.createElement("span"));
    document.body.appendChild(fragment);
    return true;
  })()`)
  const largeQuery = await evaluate(queryElementsScript({ type: "css", value: "*" }, 3))
  assert(largeQuery.matches.length === 3 && largeQuery.truncated === true &&
    largeQuery.count > 3 && largeQuery.count <= 20000,
    "Large DOM query exceeded the 20k-node scan/3-element output budget")
  if (process.env.OPENFORK_EXERCISE_SCREENCAST === "1") {
    screencastActive = true
    try {
      await send("Page.startScreencast", {
        format: "jpeg", quality: 70, maxWidth: 900, maxHeight: 700, everyNthFrame: 1,
      })
      await evaluate("document.documentElement.style.backgroundColor = 'rgb(20, 30, 40)'")
      const deadline = Date.now() + 4000
      while (Date.now() < deadline && screencastFrames.length < 2) await sleep(25)
      assert(screencastFrames.length > 0, "CDP screencast produced no captured frames")
      assert(screencastFrames.every((frame) => frame.jpeg && frame.bytes > 32 &&
        frame.bytes <= 1024 * 1024), "CDP screencast frames did not contain bounded, valid JPEG images")
    } finally {
      screencastActive = false
      await send("Page.stopScreencast").catch(() => undefined)
    }
    if (await supportsOptionalWebM()) {
      const encoded = await encodeWebM(screencastPayloads, {
        timeoutMs: 15_000, maxOutputBytes: 2 * 1024 * 1024,
      })
      const probe = spawnSync("ffprobe", [
        "-v", "error", "-show_entries", "stream=codec_name,width,height",
        "-of", "json", "pipe:0",
      ], { input: encoded, encoding: "utf8", timeout: 5000, windowsHide: true, maxBuffer: 100_000 })
      assert(probe.status === 0, "Real Chrome CDP frame capture produced an undecodable WebM file")
      const firstStream = JSON.parse(probe.stdout)?.streams?.[0]
      assert(firstStream?.codec_name === "vp8" && firstStream.width > 0 && firstStream.height > 0,
        "Real Chrome CDP frame sequence did not encode as verified VP8/WebM")
      screencastWebM = {
        bytes: encoded.byteLength, codec: firstStream.codec_name,
        width: firstStream.width, height: firstStream.height,
      }
    }
  }

  // Optional, hermetic renderer/CDP benchmark (NOT installed extension or
  // Desktop end-to-end performance). The same 21k-node synthetic page and
  // fixed operation corpus are used on every run; measurements are from the
  // actual CDP socket, not guessed timings or mocked element resolutions.
  const benchmark: Record<string, unknown> = {}
  if (process.env.OPENFORK_BROWSER_BENCHMARK === "1") {
    const version = await send("Browser.getVersion")
    const count = 15
    const measure = async (name: string, expression: string) => {
      const samples: number[] = []
      let size = 0
      let truncated = false
      for (let index = 0; index < count + 1; index++) {
        const started = performance.now()
        const result = await evaluate(expression)
        const elapsed = performance.now() - started
        if (index === 0) continue // explicitly discard cold-setup sample
        samples.push(elapsed)
        size = Buffer.byteLength(JSON.stringify(result), "utf8")
        truncated ||= result?.truncated === true
      }
      samples.sort((a, b) => a - b)
      const p = (percentile: number) => samples[Math.min(samples.length - 1,
        Math.ceil(percentile * samples.length) - 1)]!
      benchmark[name] = {
        samples: count, p50Ms: +p(0.5).toFixed(2), p95Ms: +p(0.95).toFixed(2),
        minMs: +samples[0]!.toFixed(2), maxMs: +samples.at(-1)!.toFixed(2),
        lastResponseJsonBytes: size, truncated,
      }
    }
    await measure("cdp_noop_roundtrip", "1+1")
    await measure("bounded_snapshot_21k_dom", interactiveElementsScanScript())
    await measure("bounded_query_21k_dom", queryElementsScript({ type: "css", value: "*" }, 3))
    await measure("same_origin_frame_resolve", resolveElementScript(frameSelector))
    await measure("open_shadow_resolve", resolveElementScript(shadowSelector))
    benchmark.environment = {
      engine: version.product,
      platform: process.platform,
      runtime: Bun.version,
      fixtureNodesAdded: 21000,
      chromeProcessIsolated: true,
      installedExtensionExercised: false,
      hostPeakRssBytes: process.memoryUsage().rss,
      note: "Local synthetic CDP microbenchmark; no installed-browser parity or production throughput claim",
    }
  }

  console.log(JSON.stringify({
    verdict: "PASS", lane: "isolated-headless-chrome-not-installed-extension",
    tests: ["trusted-input-and-state", "modifier-click", "keyboard-chord", "nested-scroll", "selector-wait",
      "ambiguous-locator", "open-shadow-scope", "trusted-shadow-click", "same-origin-iframe-coordinates",
      "trusted-frame-click", "trusted-frame-typing", "trusted-frame-key", "iframe-inner-hit-test", "eval-args", "utf8-budget",
      "dom-object-identity-invalidation", "bounded-semantic-query", "scoped-iframe-query",
      "scoped-shadow-query", "missing-scope-fail-closed", "bounded-huge-dom-query",
      ...(process.env.OPENFORK_EXERCISE_SCREENCAST === "1" ? ["cdp-screencast-jpeg-ack-frame"] : [])],
    nativeInputEvents: count, clickEvents: clicks.length, keyboardEvents: keys.length,
    nestedScrollY: scroll.scrollY, profile: root,
    ...(process.env.OPENFORK_EXERCISE_SCREENCAST === "1" ? {
      screencast: {
        frames: screencastFrames.length,
        jpegValid: screencastFrames.every((frame) => frame.jpeg),
        frameSizesBytes: screencastFrames.map((frame) => frame.bytes),
        playableVideoEncoded: screencastWebM !== undefined,
        ...(screencastWebM ? { decodedWebM: screencastWebM } : {}),
      },
    } : {}),
    ...(process.env.OPENFORK_BROWSER_BENCHMARK === "1" ? { benchmark } : {}),
  }, null, 2))
} finally {
  for (const request of pending.values()) request.reject(new Error("Fixture ended"))
  pending.clear()
  ws?.close()
  // Kill only the isolated process we spawned; never touch installed user apps.
  if (child.exitCode === null) child.kill()
}
