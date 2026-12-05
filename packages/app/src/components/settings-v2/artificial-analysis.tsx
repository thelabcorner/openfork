import "./settings-artificial-analysis.css"
import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { TextInputV2 } from "@opencode-ai/ui/v2/text-input-v2"
import { createEffect, createSignal, onCleanup, Show, type Component } from "solid-js"
import { useServerSDK } from "@/context/server-sdk"
import { showToast } from "@/utils/toast"
import { artificialAnalysisKeyRequest, type ArtificialAnalysisKeyStatus } from "@/utils/artificial-analysis-credential"
import { fetchIntelligenceSnapshot, invalidateIntelligenceSnapshot } from "@/utils/artificial-analysis-intelligence"

/**
 * Artificial Analysis supplies benchmark metadata, not inference. Put its
 * credential next to model settings rather than pretending it's a model provider.
 *
 * The input lives only in this mounted component. Neither stored credentials
 * nor key suffixes are ever returned to the renderer.
 */
export const ArtificialAnalysisKeySettings: Component = () => {
  const sdk = useServerSDK()
  const [status, setStatus] = createSignal<ArtificialAnalysisKeyStatus>()
  const [input, setInput] = createSignal("")
  const [reveal, setReveal] = createSignal(false)
  const [loading, setLoading] = createSignal(true)
  const [saving, setSaving] = createSignal(false)
  const [checking, setChecking] = createSignal(false)
  const [confirmRemove, setConfirmRemove] = createSignal(false)
  const [error, setError] = createSignal("")
  const [probe, setProbe] = createSignal("")
  let sequence = 0

  createEffect(() => {
    const server = sdk().server.http
    const current = ++sequence
    setLoading(true)
    setStatus(undefined)
    setError("")
    setProbe("")
    setInput("")
    setReveal(false)
    setConfirmRemove(false)
    void artificialAnalysisKeyRequest(server, "status")
      .then((result) => {
        if (sequence === current) setStatus(result)
      })
      .catch((cause: unknown) => {
        if (sequence === current) setError(cause instanceof Error ? cause.message : "Could not read key status.")
      })
      .finally(() => {
        if (sequence === current) setLoading(false)
      })
    onCleanup(() => sequence++)
  })

  const save = async () => {
    const value = input().trim()
    if (!value || saving()) return
    const server = sdk().server.http
    const current = sequence
    setSaving(true)
    setError("")
    setProbe("")
    try {
      const next = await artificialAnalysisKeyRequest(server, "save", { key: value })
      if (sequence !== current) return
      setStatus(next)
      setInput("")
      setReveal(false)
      setConfirmRemove(false)
      invalidateIntelligenceSnapshot(server.url)
      showToast({ variant: "success", icon: "check", title: "Artificial Analysis key saved" })
    } catch (cause) {
      if (sequence === current) {
        setError(cause instanceof Error ? cause.message : "Could not save Artificial Analysis key.")
      }
    } finally {
      if (sequence === current) setSaving(false)
    }
  }

  const remove = async () => {
    if (!status()?.saved || saving()) return
    const server = sdk().server.http
    const current = sequence
    setSaving(true)
    setError("")
    setProbe("")
    try {
      const next = await artificialAnalysisKeyRequest(server, "remove")
      if (sequence !== current) return
      setStatus(next)
      setInput("")
      setReveal(false)
      setConfirmRemove(false)
      invalidateIntelligenceSnapshot(server.url)
      showToast({ variant: "success", icon: "check", title: "Artificial Analysis key removed" })
    } catch (cause) {
      if (sequence === current) setError(cause instanceof Error ? cause.message : "Could not remove the key.")
    } finally {
      if (sequence === current) setSaving(false)
    }
  }

  const testConnection = async () => {
    if (!status()?.configured || checking()) return
    const server = sdk().server.http
    const current = sequence
    setChecking(true)
    setError("")
    setProbe("")
    invalidateIntelligenceSnapshot(server.url)
    try {
      const result = await fetchIntelligenceSnapshot(server)
      if (sequence !== current) return
      if (result.status === "fresh") {
        setProbe("Fresh benchmark snapshot downloaded · " + result.models.length + " scored models")
      } else if (result.status === "cached") {
        setProbe("Using saved benchmark scores · " + result.models.length + " models · no AA API request made")
      } else if (result.status === "stale") {
        setProbe("Using saved benchmark scores; refresh is delayed to conserve your AA API quota.")
      } else if (result.status === "unconfigured") {
        setProbe("The server does not have an active API key.")
      } else {
        setProbe(
          "The key is configured, but the benchmark endpoint did not respond successfully. Check the key and connection.",
        )
      }
    } catch {
      if (sequence === current) setProbe("Could not complete the connection test. Check the server and retry.")
    } finally {
      if (sequence === current) setChecking(false)
    }
  }

  return (
    <section class="settings-aa-credential" aria-label="Artificial Analysis Intelligence Index credentials">
      <div class="settings-aa-credential-head">
        <div class="min-w-0">
          <h3>Artificial Analysis · Intelligence Index</h3>
          <p>
            Use an Artificial Analysis API key to sort models by their independent benchmark scores. Scores are cached
            across restarts and refreshed approximately once per week.
          </p>
        </div>
        <span class="settings-aa-credential-status" data-configured={status()?.configured ? "" : undefined}>
          {loading() ? "Checking…" : status()?.configured ? "Configured" : "Not configured"}
        </span>
      </div>

      <form
        class="settings-aa-credential-form"
        autocomplete="off"
        onSubmit={(event) => {
          event.preventDefault()
          void save()
        }}
      >
        <TextInputV2
          type={reveal() ? "text" : "password"}
          appearance="base"
          value={input()}
          onInput={(event) => setInput(event.currentTarget.value)}
          placeholder={status()?.saved ? "Paste a replacement API key" : "Paste your Artificial Analysis API key"}
          aria-label="Artificial Analysis API key"
          autocomplete="new-password"
          spellcheck={false}
          autocorrect="off"
          autocapitalize="off"
          disabled={loading() || saving()}
        />
        <ButtonV2
          type="button"
          variant="outline"
          size="small"
          disabled={!input() || saving() || loading()}
          onClick={() => setReveal(!reveal())}
        >
          {reveal() ? "Hide" : "Show"}
        </ButtonV2>
        <ButtonV2 type="submit" size="small" disabled={!input().trim() || saving() || loading()}>
          {saving() ? "Saving…" : status()?.saved ? "Replace key" : "Save key"}
        </ButtonV2>
        <Show when={status()?.saved && !confirmRemove()}>
          <ButtonV2
            type="button"
            size="small"
            variant="outline"
            disabled={saving()}
            onClick={() => setConfirmRemove(true)}
          >
            Remove
          </ButtonV2>
        </Show>
        <Show when={status()?.saved && confirmRemove()}>
          <ButtonV2
            type="button"
            size="small"
            variant="outline"
            disabled={saving()}
            onClick={() => setConfirmRemove(false)}
          >
            Cancel
          </ButtonV2>
          <ButtonV2 type="button" size="small" variant="outline" disabled={saving()} onClick={() => void remove()}>
            Confirm removal
          </ButtonV2>
        </Show>
      </form>

      <div class="settings-aa-credential-footer">
        <span>The key is stored by your OpenFork server and never displayed again after saving.</span>
        <Show when={status()?.configured}>
          <ButtonV2
            size="small"
            type="button"
            variant="outline"
            disabled={checking() || saving()}
            onClick={() => void testConnection()}
          >
            {checking() ? "Checking…" : "Check benchmark data"}
          </ButtonV2>
        </Show>
      </div>
      <Show when={status()?.source === "environment"}>
        <p class="settings-aa-credential-note" role="status">
          An environment variable currently takes precedence over any key saved here.
        </p>
      </Show>
      <Show when={probe()}>
        <p class="settings-aa-credential-note" role="status">
          {probe()}
        </p>
      </Show>
      <Show when={error()}>
        <p class="settings-aa-credential-error" role="alert">
          {error()}
        </p>
      </Show>
    </section>
  )
}
