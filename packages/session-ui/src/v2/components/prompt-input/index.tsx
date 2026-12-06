import { createEffect, createMemo, createSignal, For, onCleanup, Show, type Accessor, type JSX } from "solid-js"
import { Portal } from "solid-js/web"
import { FileIcon } from "@opencode-ai/ui/file-icon"
import { Icon } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { ProviderIcon } from "@opencode-ai/ui/provider-icon"
import { ScrollViewOverlayScrollbar } from "@opencode-ai/ui/scroll-view"
import { useI18n } from "@opencode-ai/ui/context/i18n"
import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { Icon as IconV2 } from "@opencode-ai/ui/v2/icon"
import { IconButtonV2 } from "@opencode-ai/ui/v2/icon-button-v2"
import { KeybindV2 } from "@opencode-ai/ui/v2/keybind-v2"
import { MenuV2 } from "@opencode-ai/ui/v2/menu-v2"
import { TooltipV2 } from "@opencode-ai/ui/v2/tooltip-v2"
import { AttachmentCardV2 } from "../attachment-card-v2"
import { CommentCardV2 } from "../comment-card-v2"
import { typeLabel } from "../../../components/message-file"
import { getDirectory, getFilename } from "@opencode-ai/core/util/path"
import {
  highlightPromptInputV2Label,
  splitPromptInputV2PathSegments,
  type PromptInputV2LabelSegment,
} from "./path-label"
import type {
  PromptInputV2Attachment,
  PromptInputV2Comment,
  PromptInputV2Option,
  PromptInputV2PersistedState,
  PromptInputV2Prompt,
  PromptInputV2Suggestion,
} from "./types"
import type { PromptInputV2Interaction, PromptInputV2SelectControl } from "./interaction"
import "./attachments.css"
import { createPromptWritingHighlights } from "./writing-highlights"
import { WritingHoverBadge } from "./writing-hover-badge"
import { createWritingHoverController } from "./writing-hover-controller"

export type {
  PromptInputV2Attachment,
  PromptInputV2Comment,
  PromptInputV2Option,
  PromptInputV2PersistedState,
  PromptInputV2Suggestion,
} from "./types"

export type PromptInputV2Mode = "normal" | "shell"

export type PromptInputV2Props = {
  controller: PromptInputV2Interaction
  disabled?: boolean
  readOnly?: boolean
  borderUnderlay?: boolean
  class?: string
  modelControl?: JSX.Element
  usageControl?: JSX.Element
  autoAcceptControl?: JSX.Element
  footerControl?: JSX.Element
  /** App-owned footer control rendered immediately after the add (+) menu. */
  goalControl?: JSX.Element
  /** App-owned, session-scoped supervision control beside Goal in the editor toolbar. */
  supervisionControl?: JSX.Element
  /** App-owned prompt transformation controls rendered beside Goal. */
  revisionControl?: JSX.Element
  /** Optional app-owned submit affordance. The session-ui default remains the
   * plain send/stop button; products can progressively disclose richer send
   * policy without coupling this package to those policies. */
  submitControl?: JSX.Element
  variantControlVisible?: boolean
  attachKeybind?: string[]
  attachShortcut?: string
  /** Editor-only, app-owned annotations. Never modifies authored DOM or send. */
  writingAssistance?: {
    enabled: boolean
    status?: "off" | "idle" | "loading" | "ready" | "unavailable"
    issues: readonly {
      id: string
      start: number
      end: number
      original: string
      message: string
      category: "spelling" | "grammar"
      suggestions: readonly string[]
    }[]
    onApply: (id: string, replacement: string) => void
    onIgnore?: (word: string) => void
    onCompositionChange?: (active: boolean) => void
    undoAvailable?: boolean
    onUndo?: () => void
    autoChanges?: readonly {
      id: string
      original: string
      replacement: string
      start: number
      end: number
    }[]
    onRejectAuto?: (id: string) => void
    onDismiss?: (id: string) => void
  }
}

export function PromptInputV2(props: PromptInputV2Props) {
  const i18n = useI18n()
  const state = props.controller.state
  const view = props.controller.view
  let editor: HTMLDivElement | undefined
  let editorArea: HTMLDivElement | undefined
  let suggestionPopup: HTMLDivElement | undefined
  let correctionPopup: HTMLDivElement | undefined
  let localInput = false
  let previousParts: PromptInputV2Prompt | undefined
  const highlights = createPromptWritingHighlights()
  let highlightFrame: number | undefined
  const clearHarperHighlights = () => highlights.clear()
  onCleanup(() => {
    if (highlightFrame !== undefined) cancelAnimationFrame(highlightFrame)
    highlights.destroy()
  })
  const updateCursor = () => {
    if (!editor || !window.getSelection()?.isCollapsed) return
    props.controller.onCursor(promptInputV2Cursor(editor))
  }
  const [activeLint, setActiveLint] = createSignal<{ id: string; x: number; y: number }>()
  const [autoReview, setAutoReview] = createSignal<{ x: number; y: number }>()
  const hover = createWritingHoverController({
    highlights,
    enabled: () => Boolean(props.writingAssistance?.enabled) && state.mode === "normal" && !composing(),
    corrected: () => props.writingAssistance?.autoChanges ?? [],
    issues: () => props.writingAssistance?.issues ?? [],
  })
  const [composing, setComposing] = createSignal(false)
  createEffect(() => {
    if (!(props.writingAssistance?.autoChanges?.length ?? 0)) setAutoReview(undefined)
  })
  const activeIssue = createMemo(() => props.writingAssistance?.issues.find((item) => item.id === activeLint()?.id))
  createEffect(() => {
    if (!autoReview()) return
    const outside = (event: PointerEvent) => {
      const node = event.target
      if (node instanceof Node && correctionPopup?.contains(node)) return
      setAutoReview(undefined)
    }
    document.addEventListener("pointerdown", outside, true)
    onCleanup(() => document.removeEventListener("pointerdown", outside, true))
  })
  createEffect(() => {
    if (!activeLint()) return
    const closeOutside = (event: PointerEvent) => {
      const node = event.target
      if (node instanceof Node && suggestionPopup?.contains(node)) return
      setActiveLint(undefined)
    }
    document.addEventListener("pointerdown", closeOutside, true)
    onCleanup(() => document.removeEventListener("pointerdown", closeOutside, true))
    requestAnimationFrame(() => suggestionPopup?.querySelector<HTMLButtonElement>(
      '[data-action="prompt-grammar-accept"], [aria-label="Dismiss suggestion"]',
    )?.focus())
  })
  const mode = createMemo(() => state.mode)
  const buttons = createMemo(() => ({
    opacity: mode() === "normal" ? 1 : 0,
    "pointer-events": mode() === "normal" ? ("auto" as const) : ("none" as const),
    transition: "opacity 200ms ease",
  }))

  createEffect(() => {
    const parts = props.controller.parts()
    const draftCursor = (props.controller as { cursor?: () => number | undefined }).cursor?.()
    if (!editor) return
    if (localInput) {
      localInput = false
      // Enter/send can reset the store before the effect scheduled by the
      // last keystroke runs. Only skip reconciliation when the DOM still
      // represents the authoritative prompt; otherwise the reset must clear
      // the editor instead of being mistaken for the local input update.
      const editorParts = parsePromptInputV2Editor(editor).parts
      const visibleParts = parts.filter(
        (part): part is Exclude<PromptInputV2Prompt[number], PromptInputV2Attachment> => part.type !== "image",
      )
      if (isPromptInputV2PromptEqual(editorParts, visibleParts)) {
        previousParts = parts
        return
      }
    }
    if (previousParts && isPromptInputV2PromptEqual(previousParts, parts)) return
    previousParts = parts
    const hadFocus =
      document.activeElement === editor ||
      (editor.contains(document.activeElement) && document.activeElement !== document.body)
    // Prefer the draft's authoritative cursor (set by addMention/addAttachment/history)
    // when it differs from the editor's current cursor; otherwise preserve the
    // editor's existing cursor to keep typing position stable.
    const editorCursor = hadFocus ? promptInputV2Cursor(editor) : undefined
    const cursor = draftCursor !== undefined ? draftCursor : editorCursor
    const scrollTop = editor.scrollTop
    renderPromptInputV2Editor(editor, parts, cursor, scrollTop)
  })

  createEffect(() => {
    const parts = props.controller.parts()
    const enabled = props.writingAssistance?.enabled && mode() === "normal" && !composing()
    const issues = props.writingAssistance?.issues ?? []
    const changes = props.writingAssistance?.autoChanges ?? []
    if (highlightFrame !== undefined) cancelAnimationFrame(highlightFrame)
    if (!enabled || (!issues.length && !changes.length)) {
      highlights.clear()
      hover.clear()
      setActiveLint(undefined)
      return
    }
    highlightFrame = requestAnimationFrame(() => {
      highlightFrame = undefined
      if (!editor) return
      const text = parts.filter((part) => part.type !== "image").map((part) => part.content).join("")
      highlights.paint(editor, text, issues, changes)
    })
  })

  return (
    <div class={`relative size-full flex flex-col gap-0 ${props.class ?? ""}`}>
      <input
        ref={props.controller.setFileInput}
        type="file"
        multiple
        accept="image/png,image/jpeg,image/gif,image/webp,application/pdf,text/*,application/json,application/ld+json,application/toml,application/x-toml,application/x-yaml,application/xml,application/yaml,.c,.cc,.cjs,.conf,.cpp,.css,.csv,.cts,.env,.go,.gql,.graphql,.h,.hh,.hpp,.htm,.html,.ini,.java,.js,.json,.jsx,.log,.md,.mdx,.mjs,.mts,.py,.rb,.rs,.sass,.scss,.sh,.sql,.toml,.ts,.tsx,.txt,.xml,.yaml,.yml,.zsh"
        class="hidden"
        onChange={(event) => {
          const list = event.currentTarget.files
          if (list) props.controller.addAttachments(Array.from(list))
          event.currentTarget.value = ""
        }}
      />
      <Show when={state.popover.type !== "closed"}>
        <PromptInputV2Popover
          emptyLabel={i18n.t("ui.promptInput.noMatchingItems")}
          items={props.controller.suggestions()}
          activeID={state.popover.type === "closed" ? undefined : state.popover.activeID}
          query={state.popover.type === "closed" ? "" : state.popover.query}
          search={
            state.popover.type === "command-menu"
              ? {
                  value: state.popover.query,
                  label: i18n.t("ui.promptInput.commands"),
                  placeholder: "/",
                  onValueChange: props.controller.setQuery,
                  onKeyDown: props.controller.onKeyDown,
                }
              : undefined
          }
          onActiveChange={(item) => props.controller.dispatch({ type: "popover.active", id: item.id })}
          onSelect={(item) => props.controller.dispatch({ type: "popover.select", item })}
        />
      </Show>
      <form
        data-component="prompt-input-v2"
        data-harper-state={props.writingAssistance?.status ?? "off"}
        data-dock-border-underlay={props.borderUnderlay ? "v2" : undefined}
        class="group/prompt-input relative min-h-[96px] w-full overflow-clip rounded-xl bg-v2-background-bg-base"
        classList={{
          "shadow-[var(--v2-elevation-raised)]": !props.borderUnderlay,
          "border border-v2-icon-icon-info border-dashed": state.drag === "active",
        }}
        onSubmit={(event) => {
          event.preventDefault()
          if (!props.disabled) props.controller.submit()
        }}
        onDragEnter={props.controller.onDragEnter}
        onDragOver={props.controller.onDragOver}
        onDragLeave={props.controller.onDragLeave}
        onDrop={props.controller.onDrop}
      >
        <Show when={state.drag === "active"}>
          <div class="pointer-events-none absolute inset-0 z-20 grid place-items-center rounded-xl bg-v2-background-bg-base/90 text-v2-text-text-base">
            {i18n.t("ui.promptInput.dropFiles")}
          </div>
        </Show>

        <Show when={state.mode === "normal"}>
          <PromptInputV2Attachments
            attachments={props.controller.attachments()}
            comments={props.controller.comments()}
            files={props.controller.files()}
            activeCommentID={state.activeContextID}
            removeLabel={i18n.t("ui.promptInput.removeAttachment")}
            onAttachmentClick={props.controller.openAttachment}
            onAttachmentRemove={(attachment) => props.controller.removeAttachment(attachment.id)}
            onCommentClick={(comment) => props.controller.toggleContext(comment.key)}
            onCommentRemove={(comment) => props.controller.removeContext(comment.key)}
            onFileRemove={(item) => props.controller.removeContext(item.key)}
          />
        </Show>

        <div ref={editorArea} class="relative min-h-[60px]">
          <div
            ref={(element) => {
              editor = element
              props.controller.setEditor(element)
              renderPromptInputV2Editor(element, props.controller.parts())
            }}
            data-component="prompt-input"
            role="textbox"
            aria-multiline="true"
            aria-label={i18n.t("ui.promptInput.label")}
            contenteditable={!props.disabled && !props.readOnly}
            autocapitalize={state.mode === "normal" ? "sentences" : "off"}
            autocorrect={state.mode === "normal" && !props.writingAssistance?.enabled ? "on" : "off"}
             spellcheck={state.mode === "normal" &&
               !(props.writingAssistance?.enabled && props.writingAssistance.status === "ready" &&
                 typeof CSS !== "undefined" && CSS.highlights && typeof Highlight !== "undefined")}
            // @ts-expect-error
            autocomplete="off"
            class={"relative z-10 block min-h-[60px] max-h-[180px] w-full overflow-y-auto no-scrollbar whitespace-pre-wrap bg-transparent px-4 pt-4 pb-2 text-[13px] font-[440] leading-5 text-v2-text-text-base focus:outline-none empty:before:content-['\\200B'] [&_[data-mention=file]]:text-syntax-property [&_[data-mention=agent]]:text-syntax-type [&_[data-mention=reference]]:text-syntax-keyword [&_[data-mention=tool]]:text-v2-text-text-accent"}
            classList={{ "font-mono!": state.mode === "shell", "opacity-50": props.disabled }}
             onCompositionStart={() => {
               setComposing(true)
               props.writingAssistance?.onCompositionChange?.(true)
               clearHarperHighlights()
               setActiveLint(undefined)
             }}
             onCompositionEnd={() => {
               setComposing(false)
               props.writingAssistance?.onCompositionChange?.(false)
             }}
             onInput={(event) => {
                clearHarperHighlights()
                hover.clear()
                setActiveLint(undefined)
               const cursor = promptInputV2Cursor(event.currentTarget)
               const { parts: prompt, text } = parsePromptInputV2Editor(event.currentTarget)
              const images = props.controller.parts().filter((part) => part.type === "image")
              localInput = true
              props.controller.onInput(text, [...prompt, ...images], cursor)
            }}
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.isComposing &&
                event.key.toLowerCase() === "z" && props.writingAssistance?.undoAvailable) {
                if (props.writingAssistance.onUndo?.()) {
                  event.preventDefault()
                  event.stopPropagation()
                  return
                }
              }
              if (props.controller.onKeyDown(event)) return
              if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
                event.preventDefault()
                if (event.repeat) return
                props.controller.submit()
              }
            }}
             onKeyUp={updateCursor}
             onPointerMove={(event) => hover.onMove(event)}
             onPointerLeave={hover.onLeave}
             onScroll={hover.clear}
             onPointerUp={(event) => {
              updateCursor()
                const hit = event.button === 0 && !composing() && window.getSelection()?.isCollapsed
                if (hit && highlights.atCorrectionPoint(event.clientX, event.clientY) &&
                  props.writingAssistance?.enabled) {
                  setAutoReview({
                    x: Math.max(8, Math.min(event.clientX, window.innerWidth - 316)),
                    y: Math.max(8, Math.min(event.clientY + 10, window.innerHeight - 265)),
                  })
                  setActiveLint(undefined)
                  return
                }
                const issue = hit ? highlights.atPoint(event.clientX, event.clientY) : undefined
                if (!issue || !props.writingAssistance?.enabled) {
                setActiveLint(undefined)
                return
              }
              setActiveLint({
                id: issue.id,
                x: Math.max(8, Math.min(event.clientX, window.innerWidth - 316)),
                y: Math.max(8, Math.min(event.clientY + 10, window.innerHeight - 236)),
              })
            }}
            onPaste={props.controller.onPaste}
            onFocus={() => props.controller.dispatch({ type: "focus.editor" })}
          />
          <Show when={!props.controller.value()}>
            <div
              class="pointer-events-none absolute inset-x-0 top-0 px-4 pt-4 text-[13px] font-[440] leading-5 text-v2-text-text-faint"
              classList={{ "font-mono!": state.mode === "shell" }}
            >
              {view.placeholder?.() ??
                (state.mode === "shell"
                  ? i18n.t("ui.promptInput.placeholder.shell")
                  : i18n.t("ui.promptInput.placeholder.normal", { slash: "/", at: "@" }))}
            </div>
          </Show>
          <ScrollViewOverlayScrollbar viewport={() => editor} hoverTarget={() => editorArea} />
           <Show when={props.writingAssistance?.enabled && props.writingAssistance.undoAvailable &&
             !(props.writingAssistance.autoChanges?.length ?? 0)}>
             <button type="button" data-action="prompt-grammar-undo"
               class="absolute bottom-1 z-10 rounded px-1.5 py-0.5 text-[10px] text-v2-text-text-muted hover:bg-v2-background-bg-hover"
               style={{ right: props.writingAssistance?.issues.length ? "96px" : "16px" }}
               onClick={() => props.writingAssistance?.onUndo?.()}>
               Undo correction
             </button>
           </Show>
           <Show when={props.writingAssistance?.enabled && (props.writingAssistance.autoChanges?.length ?? 0) > 0}>
             <button type="button" data-action="prompt-grammar-auto-review"
               class="absolute bottom-1 right-4 z-10 rounded px-1.5 py-0.5 text-[10px] tabular-nums text-v2-text-text-muted hover:bg-v2-background-bg-hover"
               aria-label="Review automatic spelling corrections"
               onClick={(event) => {
                 const rect = event.currentTarget.getBoundingClientRect()
                 setAutoReview({
                   x: Math.max(8, Math.min(rect.left, window.innerWidth - 316)),
                   y: Math.max(8, Math.min(rect.bottom + 8, window.innerHeight - 265)),
                 })
                 setActiveLint(undefined)
               }}>
               {props.writingAssistance?.autoChanges?.length} auto-fixed · Review
             </button>
           </Show>
           <Show when={props.writingAssistance?.enabled && (props.writingAssistance.issues.length > 0)}>
             <button
              type="button"
              data-action="prompt-grammar-issues"
               class="absolute bottom-1 z-10 rounded px-1.5 py-0.5 text-[10px] tabular-nums text-v2-text-text-muted hover:bg-v2-background-bg-hover"
               style={{ right: props.writingAssistance?.autoChanges?.length ? "147px" : "16px" }}
               aria-label={`${props.writingAssistance?.issues.length} writing suggestions`}
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect()
                setActiveLint({
                  id: props.writingAssistance?.issues[0]?.id ?? "",
                  x: Math.max(8, Math.min(rect.left, window.innerWidth - 316)),
                  y: Math.max(8, Math.min(rect.bottom + 8, window.innerHeight - 236)),
                })
              }}
            >{props.writingAssistance?.issues.length} suggestions</button>
          </Show>
        </div>

        <div class="flex h-11 items-center px-2">
          <div
            class="flex min-w-0 flex-1 items-center gap-1"
            aria-hidden={state.mode === "shell"}
            inert={state.mode === "shell" ? true : undefined}
            style={buttons()}
          >
            <PromptInputV2AddMenu
              disabled={state.mode === "shell"}
              title={i18n.t("ui.promptInput.add")}
              keybind={props.attachKeybind ?? ["Mod", "U"]}
              attachLabel={i18n.t("ui.promptInput.attachments")}
              attachShortcut={props.attachShortcut ?? "Mod+U"}
              commandsLabel={i18n.t("ui.promptInput.commands")}
              contextLabel={i18n.t("ui.promptInput.context")}
              shellLabel={i18n.t("ui.promptInput.shell")}
              onAttach={props.controller.attach}
              onCommands={props.controller.openCommands}
              onContext={props.controller.openContext}
              onShell={props.controller.openShell}
            />
            <Show when={props.goalControl}>{props.goalControl}</Show>
            <Show when={props.supervisionControl}>{props.supervisionControl}</Show>
            <Show when={props.revisionControl}>{props.revisionControl}</Show>
            <Show when={view.agent} keyed>
              {(control) => (
                <PromptInputV2ConfiguredSelect
                  title={i18n.t("ui.promptInput.chooseAgent")}
                  keybind={["Mod", "."]}
                  control={control}
                />
              )}
            </Show>
            <Show
              when={props.modelControl}
              fallback={
                <Show when={view.model} keyed>
                  {(control) => (
                    <PromptInputV2ConfiguredSelect
                      title={i18n.t("ui.promptInput.chooseModel")}
                      keybind={["Mod", "M"]}
                      control={control}
                      model
                    />
                  )}
                </Show>
              }
            >
              {props.modelControl}
            </Show>
            <Show when={(props.variantControlVisible ?? true) && view.variant} keyed>
              {(control) => (
                <Show when={control.options().length > 1}>
                  <PromptInputV2ConfiguredSelect
                    title={i18n.t("ui.promptInput.chooseVariant")}
                    keybind={["Shift", "Mod", "D"]}
                    control={control}
                  />
                </Show>
              )}
            </Show>
            <Show when={props.usageControl}>{props.usageControl}</Show>
            <Show when={props.autoAcceptControl}>{props.autoAcceptControl}</Show>
          </div>
          <Show when={props.footerControl}>
            <div class="flex items-center pe-1">{props.footerControl}</div>
          </Show>
          <Show
            when={props.submitControl}
            fallback={
              <PromptInputV2SubmitButton
                mode={state.mode}
                stopping={view.submit.stopping()}
                disabled={!props.controller.canSubmit()}
                sendLabel={i18n.t("ui.promptInput.send")}
                stopLabel={i18n.t("ui.promptInput.stop")}
                onSubmit={props.controller.submit}
                onStop={props.controller.stop}
              />
            }
          >
            {props.submitControl}
          </Show>
        </div>
       </form>
       <div class="sr-only" role="status" aria-live="polite" aria-atomic="true">
         <Show when={props.writingAssistance?.enabled && props.writingAssistance.autoChanges?.at(-1)}>
           {(change) => `Corrected ${change().original} to ${change().replacement}. Open Review to restore the original.`}
         </Show>
       </div>
       <Show when={hover.hover() && hover.item()}>
         <Portal>
           <WritingHoverBadge
             value={hover.hover()!}
             onPointerEnter={hover.onEnterBadge}
             onPointerLeave={hover.onLeaveBadge}
             onClose={hover.clear}
             onOpen={() => {
               const current = hover.hover()
               if (!current) return
               hover.clear()
               if (current.kind === "corrected") {
                 setAutoReview({ x: current.x, y: current.y + 36 })
                 setActiveLint(undefined)
                 return
               }
               setActiveLint({ id: current.id, x: current.x, y: current.y + 36 })
               setAutoReview(undefined)
             }}
             onReject={() => {
               const current = hover.hover()
               if (!current) return
               if (current.kind === "corrected") props.writingAssistance?.onRejectAuto?.(current.id)
               else props.writingAssistance?.onDismiss?.(current.id)
               hover.clear()
             }}
           />
         </Portal>
       </Show>
        <Show when={autoReview() && props.writingAssistance?.autoChanges?.length}>
         <Portal>
            <div ref={correctionPopup}
              data-action="prompt-grammar-auto-popup" role="dialog"
             aria-label="Review automatic corrections" aria-modal="false"
             class="fixed z-[111] w-[292px] max-w-[calc(100vw-16px)] rounded-lg border border-v2-border-border-base bg-v2-background-bg-base p-2 shadow-lg"
             style={{ left: `${autoReview()?.x ?? 8}px`, top: `${autoReview()?.y ?? 8}px` }}
              onKeyDown={(event) => {
                if (event.key !== "Escape") return
                event.preventDefault()
                event.stopPropagation()
                setAutoReview(undefined)
                editor?.focus()
              }}
              onPointerDown={(event) => event.stopPropagation()}>
             <div class="mb-2 flex items-center justify-between gap-2 px-1">
               <div class="flex min-w-0 items-center gap-2">
                 <span class="inline-flex size-5 items-center justify-center rounded bg-v2-background-bg-hover text-xs text-v2-text-text-muted" aria-hidden="true">✓</span>
                 <div class="min-w-0">
                   <p class="text-xs font-semibold text-v2-text-text-base">Writing corrections</p>
                   <p class="text-[10px] leading-4 text-v2-text-text-muted">
                     {props.writingAssistance?.autoChanges?.length} applied · Hover to restore
                   </p>
                 </div>
               </div>
               <button type="button" aria-label="Close correction review"
                 class="flex size-6 shrink-0 items-center justify-center rounded text-xs text-v2-text-text-muted hover:bg-v2-background-bg-hover hover:text-v2-text-text-base"
                 onClick={() => setAutoReview(undefined)}>×</button>
             </div>
             <div class="max-h-[230px] overflow-auto rounded border border-v2-border-border-muted">
               <For each={props.writingAssistance?.autoChanges ?? []}>
                 {(change) => (
                   <div data-action="prompt-grammar-auto-entry"
                     class="group/word flex min-w-0 items-center gap-2 border-b border-v2-border-border-muted px-2 py-1.5 text-xs last:border-b-0 hover:bg-v2-background-bg-hover focus-within:bg-v2-background-bg-hover">
                     <span class="min-w-0 flex-1 truncate font-mono leading-5"
                       title={`${change.original} → ${change.replacement}`}>
                       <span class="text-v2-text-text-muted line-through decoration-v2-text-text-muted">{change.original}</span>
                       <span class="mx-1.5 text-v2-text-text-muted">→</span>
                       <span class="font-semibold text-v2-text-text-base">{change.replacement}</span>
                     </span>
                     <button type="button" data-action="prompt-grammar-auto-reject"
                       class="flex size-6 shrink-0 items-center justify-center rounded text-sm text-v2-text-text-muted opacity-0 transition-opacity motion-reduce:transition-none hover:bg-v2-background-bg-base hover:text-v2-text-text-base focus-visible:opacity-100 focus-visible:outline focus-visible:outline-1 focus-visible:outline-v2-border-border-focus group-hover/word:opacity-100 group-focus-within/word:opacity-100 max-sm:opacity-100"
                       title="Restore original"
                       aria-label={`Restore ${change.original}`}
                       onClick={() => {
                         props.writingAssistance?.onRejectAuto?.(change.id)
                         if ((props.writingAssistance?.autoChanges?.length ?? 0) <= 1) setAutoReview(undefined)
                       }}>×</button>
                   </div>
                 )}
               </For>
             </div>
             <p class="mt-2 px-1 text-[10px] leading-4 text-v2-text-text-muted">
               Restored words stay unchanged for this draft.
             </p>
           </div>
         </Portal>
       </Show>
       <Show when={activeIssue() && activeLint()}>
        <Portal>
          <div
            ref={suggestionPopup}
            data-action="prompt-grammar-suggestion-popup"
            role="dialog"
            aria-label="Writing suggestion"
            aria-modal="false"
            onKeyDown={(event) => {
              if (event.key !== "Escape") return
              event.stopPropagation()
              event.preventDefault()
              setActiveLint(undefined)
              editor?.focus()
            }}
            class="fixed z-[110] w-[292px] max-w-[calc(100vw-16px)] rounded-lg border border-v2-border-border-base bg-v2-background-bg-base p-2 shadow-lg"
            style={{ left: `${activeLint()?.x ?? 8}px`, top: `${activeLint()?.y ?? 8}px` }}
            onPointerDown={(event) => event.stopPropagation()}
          >
             <div class="mb-2 flex items-start justify-between gap-2">
               <div class="flex min-w-0 items-start gap-2">
                 <span class="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded bg-v2-background-bg-hover text-xs font-semibold text-v2-text-text-muted" aria-hidden="true">
                   {activeIssue()?.category === "spelling" ? "Aa" : "!"}
                 </span>
                 <div class="min-w-0">
                   <p class="text-[11px] font-semibold text-v2-text-text-base">
                     {activeIssue()?.category === "spelling" ? "Spelling suggestion" : "Grammar suggestion"}
                   </p>
                   <p class="mt-0.5 text-xs leading-4 text-v2-text-text-muted">{activeIssue()?.message}</p>
                 </div>
               </div>
               <button type="button" aria-label="Dismiss suggestion"
                 title="Dismiss this issue for the current draft"
                 class="flex size-6 shrink-0 items-center justify-center rounded text-sm text-v2-text-text-muted hover:bg-v2-background-bg-hover hover:text-v2-text-text-base"
                 onClick={() => {
                   const issue = activeIssue()
                   if (issue) props.writingAssistance?.onDismiss?.(issue.id)
                   setActiveLint(undefined)
                 }}>×</button>
             </div>
             <div class="max-h-[220px] space-y-1 overflow-y-auto">
               <For each={activeIssue()?.suggestions ?? []}>
                 {(suggestion) => (
                   <button
                     type="button"
                     data-action="prompt-grammar-accept"
                     class="group flex w-full min-w-0 items-center gap-2 rounded border border-v2-border-border-muted px-2 py-1.5 text-left font-mono text-xs text-v2-text-text-base hover:border-v2-border-border-base hover:bg-v2-background-bg-hover focus-visible:outline focus-visible:outline-1 focus-visible:outline-v2-border-border-focus"
                     title={suggestion || "Remove"}
                     onClick={() => {
                       const issue = activeIssue()
                       if (!issue) return
                       props.writingAssistance?.onApply(issue.id, suggestion)
                       setActiveLint(undefined)
                     }}>
                     <span class="min-w-0 flex-1 truncate">
                       <span class="text-v2-text-text-muted line-through">{activeIssue()?.original}</span>
                       <span class="mx-1.5 text-v2-text-text-muted">→</span>
                       <span class="font-semibold">{suggestion || "Remove"}</span>
                     </span>
                     <span aria-hidden="true" class="text-v2-text-text-muted opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100">↵</span>
                   </button>
                 )}
               </For>
              <Show when={!activeIssue()?.suggestions.length}>
                <p class="text-xs text-v2-text-text-muted">No automatic replacement is available.</p>
              </Show>
            </div>
            <Show when={activeIssue()?.category === "spelling" &&
              /^[A-Za-z]{2,40}$/.test(activeIssue()?.original ?? "") &&
              props.writingAssistance?.onIgnore}>
              <button type="button" data-action="prompt-grammar-ignore"
                class="mt-2 w-full rounded border-t border-v2-border-border-muted pt-2 text-left text-xs text-v2-text-text-muted hover:text-v2-text-text-base"
                onClick={() => {
                  const issue = activeIssue()
                  if (!issue) return
                  props.writingAssistance?.onIgnore?.(issue.original)
                  setActiveLint(undefined)
                }}>
                Ignore this spelling
              </button>
            </Show>
          </div>
        </Portal>
      </Show>
    </div>
  )
}

function renderPromptInputV2Editor(
  editor: HTMLDivElement,
  prompt: PromptInputV2Prompt,
  cursor?: number,
  scrollTop?: number,
) {
  const active = document.activeElement === editor
  const hadSelection = active && window.getSelection()?.rangeCount
  editor.replaceChildren(
    ...prompt.flatMap<Node>((part) => {
      if (part.type === "image") return []
      if (part.type === "text") return [document.createTextNode(part.content)]
      const mention = document.createElement("span")
      mention.textContent = part.content
      mention.contentEditable = "false"
      mention.dataset.mention =
        part.type === "file" && part.mime === "application/x-directory" ? "reference" : part.type
      if (part.type === "agent") mention.dataset.name = part.name
      if (part.type === "skill") mention.dataset.name = part.name
      if (part.type === "tool") mention.dataset.name = part.name
      if (part.type === "file") {
        mention.dataset.path = part.path
        if (part.mime) mention.dataset.mime = part.mime
        if (part.filename) mention.dataset.filename = part.filename
      }
      return [mention]
    }),
  )
  if (scrollTop !== undefined) editor.scrollTop = scrollTop
  if (active && document.activeElement !== editor) editor.focus()
  if (document.activeElement !== editor) return
  if (cursor === undefined) {
    // Fallback: keep previous behaviour (collapse to end) only when called
    // from the initial mount path that does not provide a cursor.
    if (!hadSelection) return
    const selection = window.getSelection()
    const range = document.createRange()
    range.selectNodeContents(editor)
    range.collapse(false)
    selection?.removeAllRanges()
    selection?.addRange(range)
    return
  }
  setEditorCursor(editor, cursor)
  // Ensure the restored cursor is visible without jumping to top.
  if (scrollTop === undefined) {
    const selection = window.getSelection()
    const anchor = selection?.anchorNode
    if (anchor && editor.contains(anchor)) {
      const range = selection!.getRangeAt(0)
      const rect = range.getBoundingClientRect()
      const editorRect = editor.getBoundingClientRect()
      if (rect.top < editorRect.top || rect.bottom > editorRect.bottom) {
        // Minimal scroll to keep cursor in view; preserve prior scroll if already visible.
        const target = anchor instanceof Element ? anchor : anchor.parentElement
        target?.scrollIntoView({ block: "nearest" })
      }
    }
  }
}

function setEditorCursor(editor: HTMLDivElement, cursor: number) {
  const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT)
  let remaining = cursor
  let node = walker.nextNode()
  while (node) {
    const length = node.textContent?.length ?? 0
    if (remaining <= length) {
      const range = document.createRange()
      range.setStart(node, remaining)
      range.collapse(true)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      return
    }
    remaining -= length
    node = walker.nextNode()
  }
  // Fallback: collapse to end if cursor exceeds text length (e.g. empty prompt).
  const selection = window.getSelection()
  const range = document.createRange()
  range.selectNodeContents(editor)
  range.collapse(false)
  selection?.removeAllRanges()
  selection?.addRange(range)
}

function isPromptInputV2PromptEqual(a: PromptInputV2Prompt, b: PromptInputV2Prompt): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const partA = a[i]
    const partB = b[i]
    if (partA.type !== partB.type) return false
    if (partA.type === "image" && partB.type === "image") {
      if (partA.id !== partB.id) return false
      continue
    }
    if ("content" in partA && "content" in partB) {
      if (partA.content !== partB.content) return false
      if (partA.type === "agent" && partB.type === "agent" && partA.name !== partB.name) return false
      if (partA.type === "skill" && partB.type === "skill" && partA.name !== partB.name) return false
      if (partA.type === "tool" && partB.type === "tool" && partA.name !== partB.name) return false
      if (partA.type === "file" && partB.type === "file") {
        if (partA.path !== partB.path) return false
        if (partA.mime !== partB.mime) return false
        if (partA.filename !== partB.filename) return false
      }
      continue
    }
    return false
  }
  return true
}

function parsePromptInputV2Editor(editor: HTMLDivElement) {
  const parts: Exclude<PromptInputV2Prompt[number], PromptInputV2Attachment>[] = []
  let buffer = ""
  let position = 0
  let text = ""

  const flush = () => {
    if (!buffer) return
    parts.push({ type: "text", content: buffer, start: position, end: position + buffer.length })
    position += buffer.length
    text += buffer
    buffer = ""
  }
  const mention = (element: HTMLElement) => {
    flush()
    const content = element.textContent ?? ""
    text += content
    if (element.dataset.mention === "agent") {
      parts.push({
        type: "agent",
        name: element.dataset.name ?? content.slice(1),
        content,
        start: position,
        end: position + content.length,
      })
      position += content.length
      return
    }
    if (element.dataset.mention === "skill") {
      parts.push({
        type: "skill",
        name: element.dataset.name ?? content.slice(1),
        content,
        start: position,
        end: position + content.length,
      })
      position += content.length
      return
    }
    if (element.dataset.mention === "tool") {
      parts.push({
        type: "tool",
        name: element.dataset.name ?? content.slice(1),
        content,
        start: position,
        end: position + content.length,
      })
      position += content.length
      return
    }
    parts.push({
      type: "file",
      path: element.dataset.path ?? content.slice(1),
      content,
      start: position,
      end: position + content.length,
      ...(element.dataset.mime ? { mime: element.dataset.mime } : {}),
      ...(element.dataset.filename ? { filename: element.dataset.filename } : {}),
    })
    position += content.length
  }
  const visit = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      buffer += node.textContent ?? ""
      return
    }
    if (!(node instanceof HTMLElement)) return
    if (node.dataset.mention) {
      mention(node)
      return
    }
    if (node.tagName === "BR") {
      buffer += "\n"
      return
    }
    Array.from(node.childNodes).forEach(visit)
  }

  Array.from(editor.childNodes).forEach((node, index, nodes) => {
    visit(node)
    if (node instanceof HTMLElement && ["DIV", "P"].includes(node.tagName) && index < nodes.length - 1) buffer += "\n"
  })
  flush()
  if (
    parts.every((part) => part.type === "text") &&
    parts.every((part) => part.content.replace(/[\n\u200B]/g, "") === "")
  ) {
    return { parts: [{ type: "text" as const, content: "", start: 0, end: 0 }], text: "" }
  }
  if (parts.length > 0) return { parts, text }
  return { parts: [{ type: "text" as const, content: "", start: 0, end: 0 }], text: "" }
}

function promptInputV2Cursor(editor: HTMLDivElement) {
  const selection = window.getSelection()
  if (!selection?.rangeCount || !editor.contains(selection.anchorNode)) return editor.textContent?.length ?? 0
  const range = selection.getRangeAt(0).cloneRange()
  range.selectNodeContents(editor)
  range.setEnd(selection.anchorNode!, selection.anchorOffset)
  return range.toString().length
}

export function PromptInputV2Attachments(props: {
  attachments: PromptInputV2Attachment[]
  comments?: PromptInputV2Comment[]
  files?: PromptInputV2Comment[]
  activeCommentID?: string
  removeLabel: string
  onAttachmentClick?: (attachment: PromptInputV2Attachment) => void
  onAttachmentRemove: (attachment: PromptInputV2Attachment) => void
  onCommentClick?: (comment: PromptInputV2Comment) => void
  onCommentRemove?: (comment: PromptInputV2Comment) => void
  onFileRemove?: (item: PromptInputV2Comment) => void
}) {
  const i18n = useI18n()
  return (
    <Show when={props.attachments.length > 0 || (props.comments?.length ?? 0) > 0 || (props.files?.length ?? 0) > 0}>
      <div data-component="prompt-input-v2-attachments" data-slot="prompt-attachments" class="relative">
        <div
          data-slot="prompt-attachments-scroll"
          class="flex flex-nowrap gap-2 overflow-x-auto no-scrollbar px-2 pt-2 pb-1"
        >
          <For each={props.files ?? []}>
            {(item) => (
              <div class="relative group shrink-0">
                <TooltipV2 value={item.path} placement="top" openDelay={800} contentClass="break-all">
                  <AttachmentCardV2 title={getFilename(item.path)} hover={item.path}>
                    <FileIcon node={{ path: item.path, type: "file" }} />
                    <span class="truncate">{getDirectory(item.path)}</span>
                    <Show when={item.selection}>
                      {(sel) =>
                        sel().startLine === sel().endLine
                          ? `:${sel().startLine}`
                          : `:${sel().startLine}-${sel().endLine}`
                      }
                    </Show>
                  </AttachmentCardV2>
                </TooltipV2>
                <button
                  type="button"
                  onClick={() => props.onFileRemove?.(item)}
                  class="absolute -top-1 -end-1 size-4 rounded-full bg-v2-icon-icon-muted outline-solid outline-1 outline-v2-icon-icon-contrast flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                  aria-label={props.removeLabel}
                >
                  <IconV2 name="outline-xmark" class="text-v2-icon-icon-contrast" />
                </button>
              </div>
            )}
          </For>
          <For each={props.comments ?? []}>
            {(comment) => (
              <div class="relative group shrink-0">
                <TooltipV2
                  value={comment.comment}
                  placement="top"
                  openDelay={800}
                  contentClass="max-w-[300px] break-words"
                >
                  <CommentCardV2
                    comment={comment.comment ?? ""}
                    path={comment.path}
                    selection={comment.selection}
                    active={comment.key === props.activeCommentID}
                    onClick={() => props.onCommentClick?.(comment)}
                  />
                </TooltipV2>
                <button
                  type="button"
                  onClick={() => props.onCommentRemove?.(comment)}
                  class="absolute -top-1 -end-1 size-4 rounded-full bg-v2-icon-icon-muted outline-solid outline-1 outline-v2-icon-icon-contrast flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                  aria-label={props.removeLabel}
                >
                  <IconV2 name="outline-xmark" class="text-v2-icon-icon-contrast" />
                </button>
              </div>
            )}
          </For>
          <For each={props.attachments}>
            {(attachment) => (
              <div class="relative group shrink-0">
                <TooltipV2 value={attachment.filename} placement="top" contentClass="break-all">
                  <Show
                    when={attachment.mime.startsWith("image/")}
                    fallback={
                      <AttachmentCardV2 title={attachment.filename}>
                        {typeLabel(attachment.filename, attachment.mime, i18n.t("ui.common.file"))}
                      </AttachmentCardV2>
                    }
                  >
                    <img
                      src={attachment.blob.url}
                      alt={attachment.filename}
                      class="w-[58px] h-[46px] rounded-[6px] object-cover"
                      onClick={() => props.onAttachmentClick?.(attachment)}
                    />
                    <div class="absolute inset-0 rounded-[6px] shadow-[inset_0_0_0_0.5px_var(--v2-border-border-base)] pointer-events-none" />
                  </Show>
                </TooltipV2>
                <button
                  type="button"
                  onClick={() => props.onAttachmentRemove(attachment)}
                  class="absolute -top-1 -end-1 size-4 rounded-full bg-v2-icon-icon-muted outline-solid outline-1 outline-v2-icon-icon-contrast flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                  aria-label={props.removeLabel}
                >
                  <IconV2 name="outline-xmark" class="text-v2-icon-icon-contrast" />
                </button>
              </div>
            )}
          </For>
        </div>
        <div
          data-slot="prompt-attachments-fade-left"
          class="pointer-events-none absolute inset-y-0 start-0 z-10 w-6 bg-[linear-gradient(to_right,var(--v2-background-bg-base),transparent)] rtl:bg-[linear-gradient(to_left,var(--v2-background-bg-base),transparent)]"
        />
        <div
          data-slot="prompt-attachments-fade-right"
          class="pointer-events-none absolute inset-y-0 end-0 z-10 w-6 bg-[linear-gradient(to_left,var(--v2-background-bg-base),transparent)] rtl:bg-[linear-gradient(to_right,var(--v2-background-bg-base),transparent)]"
        />
      </div>
    </Show>
  )
}

export function PromptInputV2AddMenu(props: {
  disabled?: boolean
  title: string
  keybind?: string[]
  attachLabel: string
  attachShortcut?: string
  commandsLabel: string
  contextLabel: string
  shellLabel: string
  onAttach: () => void
  onCommands: () => void
  onContext: () => void
  onShell: () => void
}) {
  return (
    <TooltipV2
      placement="top"
      value={
        <>
          {props.title}
          <KeybindV2 keys={props.keybind ?? []} variant="neutral" />
        </>
      }
    >
      <MenuV2 gutter={6} modal={false} placement="top-start">
        <MenuV2.Trigger
          as={IconButtonV2}
          data-action="prompt-attach"
          type="button"
          icon={<IconV2 name="plus" />}
          variant="ghost-muted"
          size="large"
          disabled={props.disabled}
          aria-label={props.title}
        />
        <MenuV2.Portal>
          <MenuV2.Content style={{ "min-width": "180px" }}>
            <MenuV2.Item onSelect={props.onAttach} shortcut={props.attachShortcut}>
              {props.attachLabel}
            </MenuV2.Item>
            <MenuV2.Separator />
            <MenuV2.Item onSelect={props.onCommands} shortcut="/">
              {props.commandsLabel}
            </MenuV2.Item>
            <MenuV2.Item onSelect={props.onContext} shortcut="@">
              {props.contextLabel}
            </MenuV2.Item>
            <MenuV2.Item onSelect={props.onShell} shortcut="!">
              {props.shellLabel}
            </MenuV2.Item>
          </MenuV2.Content>
        </MenuV2.Portal>
      </MenuV2>
    </TooltipV2>
  )
}

function PromptInputV2ConfiguredSelect(props: {
  title: string
  keybind?: string[]
  control: PromptInputV2SelectControl
  model?: boolean
}) {
  const current = () => props.control.current()
  const providerID = () => props.control.options().find((option) => option.id === current())?.providerID
  return (
    <PromptInputV2Select
      title={props.title}
      keybind={props.control.keybind?.() ?? props.keybind}
      options={props.control.options()}
      current={current()}
      variant={!props.model}
      currentIcon={
        <>
          <Show
            when={props.model && providerID()}
            fallback={
              props.model ? undefined : (
                <PromptInputV2VariantIcon
                  value={current()}
                  index={props.control.options().findIndex((option) => option.id === current())}
                />
              )
            }
          >
            <ProviderIcon id={providerID()!} class="size-4 shrink-0 opacity-60" />
          </Show>
        </>
      }
      onSelect={props.control.onSelect}
      manage={props.control.manage}
    />
  )
}

export function PromptInputV2Select(props: {
  title: string
  keybind?: string[]
  options: PromptInputV2Option[]
  current: string
  currentIcon?: JSX.Element
  variant?: boolean
  class?: string
  onOpenChange?: (open: boolean) => void
  onSelect: (id: string) => void
  manage?: {
    label: string
    onSelect: () => void
  }
}) {
  return (
    <TooltipV2
      placement="top"
      value={
        <>
          {props.title}
          <KeybindV2 keys={props.keybind ?? []} variant="neutral" />
        </>
      }
    >
      <MenuV2 gutter={6} modal={false} placement="top-start" onOpenChange={props.onOpenChange}>
        <MenuV2.Trigger
          as={ButtonV2}
          variant="ghost-muted"
          size="normal"
          class={`max-w-[220px] justify-start ![font-weight:440] ${props.class ?? ""}`}
          aria-label={props.title}
        >
          {props.currentIcon}
          <span class="truncate capitalize leading-5">
            {props.options.find((option) => option.id === props.current)?.label ?? props.current}
          </span>
          <span class="-ms-0.5 -me-1 flex shrink-0">
            <IconV2 name="chevron-down" />
          </span>
        </MenuV2.Trigger>
        <MenuV2.Portal>
          <MenuV2.Content>
            <MenuV2.RadioGroup value={props.current} onChange={props.onSelect}>
              <For each={props.options}>
                {(option) => (
                  <MenuV2.RadioItem value={option.id} class="capitalize" closeOnSelect>
                    <span class="flex items-center gap-2">
                      <Show when={props.variant}>
                        <PromptInputV2VariantIcon value={option.id} index={props.options.indexOf(option)} />
                      </Show>
                      {option.label}
                    </span>
                  </MenuV2.RadioItem>
                )}
              </For>
            </MenuV2.RadioGroup>
            <Show when={props.manage}>
              {(manage) => (
                <>
                  <MenuV2.Separator />
                  <MenuV2.Item onSelect={manage().onSelect}>
                    <IconV2 name="outline-sliders" size="small" />
                    <span class="min-w-0 flex-1 truncate">{manage().label}</span>
                  </MenuV2.Item>
                </>
              )}
            </Show>
          </MenuV2.Content>
        </MenuV2.Portal>
      </MenuV2>
    </TooltipV2>
  )
}

function PromptInputV2VariantIcon(props: { value: string; index: number }) {
  const icons = [
    "brain",
    "dash",
    "glasses",
    "task",
    "subagent",
    "code",
    "mcp",
    "prompt",
    "selector",
    "sliders",
  ] as const
  const name = icons[props.index % icons.length]
  return <Icon name={name} size="small" class="shrink-0 text-icon-info-active" />
}

export function PromptInputV2Popover(props: {
  emptyLabel: string
  items: PromptInputV2Suggestion[]
  activeID?: string
  /** Render in normal flow instead of floating above the composer. Useful inside clipped dock surfaces. */
  inline?: boolean
  /** Current typed query, used for pragmatic substring highlighting when an item has no server-computed `positions`. */
  query?: string
  search?: {
    value: string
    label: string
    placeholder: string
    onValueChange: (value: string) => void
    onKeyDown: (event: KeyboardEvent) => void
  }
  onActiveChange: (item: PromptInputV2Suggestion) => void
  onSelect: (item: PromptInputV2Suggestion) => void
}) {
  return (
    <div
      classList={{
        "z-40 flex flex-col overflow-auto rounded-[10px] border border-v2-border-border-muted bg-v2-background-bg-base p-1 shadow-[var(--v2-elevation-floating)] no-scrollbar": true,
        "absolute inset-x-0 -top-2 max-h-72 -translate-y-full": !props.inline,
        "relative mt-1 max-h-52 w-full shrink-0": props.inline,
      }}
      onMouseDown={(event) => event.preventDefault()}
    >
      <Show when={props.search}>
        {(search) => (
          <div class="mb-1 border-b border-v2-border-border-muted px-1.5 pb-1">
            <input
              ref={(element) => requestAnimationFrame(() => element.focus())}
              value={search().value}
              aria-label={search().label}
              placeholder={search().placeholder}
              class="w-full bg-transparent px-0.5 py-1 text-[12.5px] leading-4 text-v2-text-text-base outline-none placeholder:text-v2-text-text-faint"
              onInput={(event) => search().onValueChange(event.currentTarget.value)}
              onKeyDown={(event) => search().onKeyDown(event)}
              onMouseDown={(event) => event.stopPropagation()}
            />
          </div>
        )}
      </Show>
      <Show
        when={props.items.length > 0}
        fallback={<div class="px-2 py-2 text-[12px] text-v2-text-text-faint">{props.emptyLabel}</div>}
      >
        <For each={props.items}>
          {(item) => (
            <button
              type="button"
              tabIndex={-1}
              data-suggestion-id={item.id}
              class="flex h-[26px] w-full shrink-0 items-center gap-2 rounded-[6px] px-1.5 text-start hover:bg-v2-overlay-simple-overlay-hover"
              classList={{ "bg-v2-overlay-simple-overlay-hover": props.activeID === item.id }}
              onPointerMove={() => props.onActiveChange(item)}
              onClick={() => props.onSelect(item)}
            >
              <div class="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
                <PromptInputV2SuggestionIcon item={item} active={props.activeID === item.id} />
                <div
                  class="flex min-w-0 items-baseline gap-1.5 overflow-hidden"
                  classList={{
                    "flex-1": item.kind === "file",
                    "shrink-0 max-w-[48%]": item.kind !== "file",
                  }}
                >
                  <PromptInputV2SuggestionLabel item={item} query={props.query} />
                </div>
                <Show when={item.kind !== "file" && item.description}>
                  <span class="min-w-0 flex-1 truncate text-[12px] leading-4 text-v2-text-text-faint">
                    {item.description}
                  </span>
                </Show>
              </div>
              <Show when={promptInputV2SuggestionMeta(item)}>
                {(meta) => <span class="shrink-0 text-[10.5px] tabular-nums text-v2-text-text-faint">{meta()}</span>}
              </Show>
              <Show when={item.keybind?.length}>
                <KeybindV2 keys={item.keybind ?? []} variant="ghost" />
              </Show>
            </button>
          )}
        </For>
      </Show>
    </div>
  )
}

// Right-aligned, muted metadata (file size / modified time / line count), when available.
// Only file-search results currently carry size/mtime/lineCount end-to-end — see
// searchContextFiles's mapping in prompt-input-v2.tsx.
function promptInputV2SuggestionMeta(item: PromptInputV2Suggestion): string | undefined {
  if (item.kind !== "file") return undefined
  // Directory size/line metadata is not meaningful in this picker. More
  // importantly, old/cold index rows can surface numeric zero sentinels for a
  // directory; rendering those produces the misleading "0 B · 0 lines" UI.
  if (item.isDir) return undefined
  const parts: string[] = []
  if (typeof item.size === "number" && Number.isFinite(item.size) && item.size >= 0)
    parts.push(formatPromptInputV2FileSize(item.size))
  // Epoch-0 / negative timestamps are coerced-absent metadata, never real.
  if (typeof item.mtime === "number" && Number.isFinite(item.mtime) && item.mtime > 0)
    parts.push(formatPromptInputV2RelativeTime(item.mtime))
  if (typeof item.lineCount === "number" && Number.isFinite(item.lineCount) && item.lineCount >= 0)
    parts.push(formatPromptInputV2LineCount(item.lineCount))
  return parts.length > 0 ? parts.join(" · ") : undefined
}

function formatPromptInputV2LineCount(lines: number): string {
  if (!Number.isFinite(lines) || lines < 0) return ""
  if (lines === 1) return "1 line"
  if (lines < 1000) return `${lines} lines`
  if (lines < 10000) return `${(lines / 1000).toFixed(1)}k lines`
  return `${Math.round(lines / 1000)}k lines`
}

function formatPromptInputV2FileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ""
  if (bytes < 1000) return `${bytes} B`
  const units = ["KB", "MB", "GB", "TB"]
  let value = bytes / 1000
  let unitIndex = 0
  while (value >= 1000 && unitIndex < units.length - 1) {
    value /= 1000
    unitIndex++
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unitIndex]}`
}

function formatPromptInputV2RelativeTime(mtimeMs: number, now: number = Date.now()): string {
  // Non-positive timestamps are coerced-absent metadata (epoch 0 = 1970), never real.
  if (!Number.isFinite(mtimeMs) || mtimeMs <= 0) return ""
  const deltaMs = now - mtimeMs
  if (!Number.isFinite(deltaMs)) return ""
  if (deltaMs < 0) return "just now"
  const seconds = Math.floor(deltaMs / 1000)
  if (seconds < 45) return "just now"
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}d ago`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months}mo ago`
  const years = Math.floor(months / 12)
  return `${years}y ago`
}

// Highlights matched characters in a suggestion's label. Prefers server-
// computed `positions` (character offsets into `label`, only present on
// file-search results today — see MentionResult in packages/app/src/context/file.tsx).
// Falls back to a plain case-insensitive substring match against the typed
// query for everything else (agents/references/resources/recent files/
// commands), since useFilteredList's client-side fuzzysort filtering doesn't
// expose match indices. This is a deliberate pragmatic choice, not a
// fabricated positions array.
function PromptInputV2SuggestionLabel(props: { item: PromptInputV2Suggestion; query?: string }) {
  const split = createMemo(() => {
    // Only file-kind suggestions carry a full path as their label (recent files /
    // searchContextFiles results) — split those into a bright filename + a muted
    // directory, mirroring how dense IDE pickers (JetBrains, VS Code) present paths.
    if (props.item.kind !== "file") return undefined
    return splitPromptInputV2PathSegments(props.item.label, props.item.positions, props.query)
  })
  return (
    <Show
      when={split()}
      fallback={
        <span class="min-w-0 truncate text-[12.5px] font-[440] leading-4 text-v2-text-text-base">
          <PromptInputV2LabelSegments
            segments={highlightPromptInputV2Label(props.item.label, props.item.positions, props.query)}
          />
        </span>
      }
    >
      {(value) => (
        <>
          <span class="min-w-0 truncate text-[12.5px] font-[440] leading-4 text-v2-text-text-base">
            <PromptInputV2LabelSegments segments={value().nameSegments} />
          </span>
          <Show when={value().dirSegments.length}>
            <span class="min-w-0 truncate text-[11px] font-[440] leading-4 text-v2-text-text-faint">
              <PromptInputV2LabelSegments segments={value().dirSegments} />
            </span>
          </Show>
        </>
      )}
    </Show>
  )
}

function PromptInputV2LabelSegments(props: { segments: PromptInputV2LabelSegment[] }) {
  return (
    <For each={props.segments}>
      {(segment) =>
        segment.matched ? <span class="font-[600] text-v2-text-text-accent">{segment.text}</span> : <>{segment.text}</>
      }
    </For>
  )
}

export function PromptInputV2SubmitButton(props: {
  mode: PromptInputV2Mode
  stopping: boolean
  disabled: boolean
  sendLabel: string
  stopLabel: string
  onSubmit: () => void
  onStop: () => void
}) {
  return (
    <TooltipV2
      placement="top"
      inactive={!props.stopping && props.disabled}
      value={props.stopping ? props.stopLabel : props.sendLabel}
    >
      <IconButton
        data-action="prompt-submit"
        type="button"
        disabled={!props.stopping && props.disabled}
        tabIndex={props.mode === "normal" ? undefined : -1}
        icon={props.stopping ? "stop" : props.mode === "shell" ? "arrow-undo-down" : "arrow-up"}
        variant="primary"
        class="size-7 rounded-md p-[6px] text-v2-icon-icon-muted shadow-[var(--v2-elevation-button-contrast)] disabled:opacity-50"
        style={{
          "background-image":
            "linear-gradient(180deg,var(--v2-alpha-light-20) 0%,var(--v2-alpha-light-0) 100%),linear-gradient(90deg,var(--v2-background-bg-contrast) 0%,var(--v2-background-bg-contrast) 100%)",
        }}
        aria-label={props.stopping ? props.stopLabel : props.sendLabel}
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          if (props.stopping) {
            props.onStop()
            return
          }
          props.onSubmit()
        }}
      />
    </TooltipV2>
  )
}

function PromptInputV2SuggestionIcon(props: { item: PromptInputV2Suggestion; active?: boolean }) {
  const color = props.active ? "text-v2-icon-icon-base" : "text-v2-icon-icon-muted"
  if (props.item.kind === "agent") return <Icon name="brain" size="small" class={`shrink-0 ${color}`} />
  if (props.item.kind === "command") return <Icon name="terminal" size="small" class={`shrink-0 ${color}`} />
  if (props.item.kind === "tool") return <Icon name="code" size="small" class={`shrink-0 ${color}`} />
  if (props.item.kind === "skill") return <Icon name="prompt" size="small" class={`shrink-0 ${color}`} />
  if (props.item.kind === "resource") return <Icon name="mcp" size="small" class={`shrink-0 ${color}`} />
  return (
    <FileIcon
      node={{
        path: props.item.path ?? props.item.label,
        type: props.item.kind === "reference" || props.item.isDir ? "directory" : "file",
      }}
      class={`size-4 shrink-0 ${color}`}
    />
  )
}
