// Small shared pieces of the Relays dashboard. None of them knows about
// relays: they take values and callbacks, so the page component keeps every
// piece of logic and these only draw.

import { useEffect, useId, useState, type ReactNode } from "react"
import { useI18n } from "../lib/i18n"

export type Tone = "ok" | "warn" | "danger" | "muted" | "info"

// A switch built on a native checkbox: same change events, same disabled
// semantics, and keyboard and screen-reader behaviour come for free.
export function Switch({
  checked,
  disabled,
  onChange,
  id,
  title,
  label,
}: {
  checked: boolean
  disabled?: boolean
  onChange: (next: boolean) => void
  id?: string
  title?: string
  // Spoken name for switches that show no visible label.
  label: string
}) {
  const auto = useId()
  const inputId = id ?? auto
  return (
    <label className={`rx-switch ${disabled ? "is-disabled" : ""}`} htmlFor={inputId} title={title}>
      <input
        id={inputId}
        type="checkbox"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="rx-switch-track" aria-hidden="true">
        <span className="rx-switch-thumb" />
      </span>
    </label>
  )
}

// A titled setting with its switch on the end of the row.
export function Toggle({
  checked,
  disabled,
  onChange,
  label,
  description,
}: {
  checked: boolean
  disabled?: boolean
  onChange: (next: boolean) => void
  label: string
  description?: string
}) {
  const textId = useId()
  return (
    <div className={`rx-toggle-row ${disabled ? "is-disabled" : ""}`}>
      <div className="rx-toggle-text">
        <label className="rx-toggle-label" htmlFor={textId}>
          {label}
        </label>
        {description && <div className="rx-toggle-desc">{description}</div>}
      </div>
      <Switch id={textId} checked={checked} disabled={disabled} onChange={onChange} label={label} />
    </div>
  )
}

export function StatusBadge({ tone, title, children }: { tone: Tone; title?: string; children: ReactNode }) {
  return (
    <span className={`rx-badge is-${tone}`} title={title}>
      <span className="rx-badge-dot" aria-hidden="true" />
      {children}
    </span>
  )
}

// Puts text on the clipboard. The Clipboard API needs a permission (or a
// recent click), so when it refuses, the older selection-based copy is tried
// before giving up.
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {}
  try {
    const area = document.createElement("textarea")
    area.value = text
    area.setAttribute("readonly", "")
    area.style.position = "fixed"
    area.style.opacity = "0"
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand("copy")
    area.remove()
    return ok
  } catch {
    return false
  }
}

// Copies text to the clipboard and says so for a moment.
export function CopyButton({ text, label }: { text: string; label?: string }) {
  const { t } = useI18n()
  const [copied, setCopied] = useState<boolean | null>(null)
  const copy = async () => {
    const ok = await copyToClipboard(text)
    setCopied(ok)
    setTimeout(() => setCopied(null), 1500)
  }
  return (
    <button type="button" className="btn btn-xs rx-copy" onClick={() => void copy()} title={label ?? t("Copy")}>
      {copied === true ? t("Copied") : copied === false ? t("Copy failed") : label ?? t("Copy")}
    </button>
  )
}

export type ConfirmRequest = {
  title: string
  message: string
  confirmLabel: string
  // Runs when the user confirms. The dialog closes by itself when it resolves.
  run: () => Promise<void>
}

// Replacement for window.confirm on destructive actions: same decision, but
// styled like the rest of the panel and readable in both directions.
export function ConfirmDialog({
  request,
  busy,
  onCancel,
}: {
  request: ConfirmRequest | null
  busy: boolean
  onCancel: () => void
}) {
  const { t } = useI18n()
  const [running, setRunning] = useState(false)

  useEffect(() => {
    if (!request) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [request, onCancel])

  if (!request) return null
  return (
    <div className="modal-backdrop rx-confirm-backdrop" onClick={() => !running && onCancel()}>
      <div
        className="rx-confirm"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rx-confirm-title"
        aria-busy={running || busy}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="rx-confirm-icon" aria-hidden="true">
          ⚠
        </div>
        <h3 id="rx-confirm-title">{request.title}</h3>
        <p>{request.message}</p>
        <div className="rx-confirm-actions">
          <button type="button" className="btn" disabled={running || busy} onClick={onCancel}>
            {t("Cancel")}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={running || busy}
            onClick={() => {
              setRunning(true)
              // The action reports its own errors on the page; the dialog only
              // has to close once it is over, whichever way it went.
              void request
                .run()
                .catch(() => {})
                .finally(() => {
                  setRunning(false)
                  onCancel()
                })
            }}
          >
            {request.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
