import { createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { Icon } from "@opencode-ai/ui/icon"
import { useLanguage } from "@/context/language"

/**
 * Lossless inspection of the *retained, sanitized* OXP payload. Specialized
 * viewers are the primary presentation; this disclosure is the audit trail for
 * fields not claimed by a specialized parser (nested arguments, arrays, etc.).
 *
 * Only mounted for an expanded tool row, and the tree is only constructed
 * after this disclosure opens. Never execute strings or interpret them as HTML.
 */
export function OxpPayloadInspector(props: {
  label: string
  value: unknown
  summaryOnly?: boolean
  hint?: string
}) {
  const language = useLanguage()
  const [open, setOpen] = createSignal(false)
  const [copied, setCopied] = createSignal(false)
  let copyTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(copyTimer))
  const serialized = createMemo(() => {
    try {
      return JSON.stringify(props.value, null, 2) ?? String(props.value)
    } catch {
      return String(props.value)
    }
  })

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(serialized())
      setCopied(true)
      clearTimeout(copyTimer)
      copyTimer = setTimeout(() => setCopied(false), 1400)
    } catch {
      // Clipboard permission may be unavailable in a detached dev preview.
    }
  }

  return (
    <div data-component="oxp-payload" data-summary={props.summaryOnly ? "true" : undefined}>
      <div data-slot="oxp-payload-header">
        <button
          type="button"
          data-slot="oxp-payload-toggle"
          aria-expanded={open()}
          onClick={() => setOpen(!open())}
        >
          <Icon name={open() ? "chevron-down" : "chevron-right"} size="small" />
          <span>{props.label}</span>
          <Show when={props.summaryOnly}>
            <span data-slot="oxp-payload-hint">{props.hint ?? language.t("oxpActivity.detail.summaryOnly")}</span>
          </Show>
        </button>
        <button
          type="button"
          data-slot="oxp-payload-copy"
          aria-label={language.t(copied() ? "oxpActivity.detail.copied" : "oxpActivity.detail.copy")}
          title={language.t(copied() ? "oxpActivity.detail.copied" : "oxpActivity.detail.copy")}
          onClick={() => void copy()}
        >
          <Icon name={copied() ? "check" : "copy"} size="small" />
        </button>
      </div>
      <Show when={open()}>
        <div data-slot="oxp-payload-tree">
          <PayloadNode
            name=""
            value={props.value}
            depth={0}
            expandLabel={language.t("oxpActivity.detail.expandPayload")}
            collapseLabel={language.t("oxpActivity.detail.collapsePayload")}
          />
        </div>
      </Show>
    </div>
  )
}

function entries(value: unknown): Array<[string, unknown]> | undefined {
  if (Array.isArray(value)) return value.map((entry, index) => [String(index), entry])
  if (value !== null && typeof value === "object") return Object.entries(value as Record<string, unknown>)
  return undefined
}

function preview(value: unknown): string {
  if (Array.isArray(value)) return value.length ? `[${value.length}]` : "[]"
  if (value !== null && typeof value === "object") {
    const size = Object.keys(value).length
    return size ? `{${size}}` : "{}"
  }
  if (typeof value === "string") return JSON.stringify(value)
  if (value === undefined) return "undefined"
  return String(value)
}

function PayloadNode(props: { name: string; value: unknown; depth: number; expandLabel: string; collapseLabel: string }) {
  const [open, setOpen] = createSignal(props.depth === 0)
  const children = createMemo(() => entries(props.value))
  const expandable = () => children() !== undefined && children()!.length > 0
  return (
    <div data-slot="oxp-payload-node">
      <div data-slot="oxp-payload-line">
        <Show when={expandable()} fallback={<span data-slot="oxp-payload-spacer" />}>
          <button
            type="button"
            data-slot="oxp-payload-chevron"
            aria-label={open() ? props.collapseLabel : props.expandLabel}
            aria-expanded={open()}
            onClick={() => setOpen(!open())}
          >
            <Icon name={open() ? "chevron-down" : "chevron-right"} size="small" />
          </button>
        </Show>
        <Show when={props.name !== ""}>
          <span data-slot="oxp-payload-key">{props.name}</span>
          <span data-slot="oxp-payload-punctuation">:</span>
        </Show>
        <span data-slot="oxp-payload-value" data-type={typeof props.value}>
          {preview(props.value)}
        </span>
      </div>
      <Show when={expandable() && open()}>
        <div data-slot="oxp-payload-children">
          <For each={children()}>
            {([name, value]) => (
              <PayloadNode
                name={name}
                value={value}
                depth={props.depth + 1}
                expandLabel={props.expandLabel}
                collapseLabel={props.collapseLabel}
              />
            )}
          </For>
        </div>
      </Show>
    </div>
  )
}
