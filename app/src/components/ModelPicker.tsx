import { memo, useEffect, useMemo, useRef, useState } from "react"
import { get } from "../lib/api"
import type { ModelInfo, ModelRef, ProviderInfo } from "../lib/types"
import { useI18n } from "../lib/i18n"

type Props = {
  models: ModelInfo[]
  value: ModelRef | null
  onPick: (ref: ModelRef) => void
  onClose: () => void
}

// نام نمایشی پرووایدرها یک‌بار خوانده و در همین ماژول نگه داشته می‌شود؛ باز
// شدن دوبارهٔ فهرست نباید چند درخواست هم‌زمان بفرستد. هر باز شدن نام‌ها را تازه
// می‌کند تا پرووایدری که همین حالا در تنظیمات وصل شده هم نام درست بگیرد.
const providerNames = new Map<string, string>()
let namesInFlight: Promise<void> | null = null

function loadProviderNames(): Promise<void> {
  if (namesInFlight) return namesInFlight
  namesInFlight = get<{ data: ProviderInfo[] }>("/api/provider")
    .then((res) => {
      for (const p of res?.data ?? []) {
        if (p?.id) providerNames.set(p.id, p.name || p.id)
      }
    })
    .catch(() => {})
    .finally(() => {
      namesInFlight = null
    })
  return namesInFlight
}

function useProviderNames(): number {
  const [version, setVersion] = useState(0)
  useEffect(() => {
    let alive = true
    void loadProviderNames().then(() => {
      if (alive) setVersion((v) => v + 1)
    })
    return () => {
      alive = false
    }
  }, [])
  return version
}

function modelMatches(m: ModelInfo, q: string) {
  return `${m.name} ${m.modelID ?? ""} ${m.id}`.toLowerCase().includes(q)
}

export const ModelPicker = memo(function ModelPicker({ models, value, onPick, onClose }: Props) {
  const { t } = useI18n()
  const namesVersion = useProviderNames()
  const [query, setQuery] = useState("")
  // null یعنی فهرست پرووایدرها؛ هر مقدار دیگر یعنی مدل‌های همان پرووایدر.
  const [providerID, setProviderID] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<string | null>(null)
  const box = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const down = (e: MouseEvent) => {
      const target = e.target as Node
      // دکمه‌ی بازکننده هم‌خانواده‌ی همین پاپ‌اور است؛ اگر آن را «بیرون» حساب
      // کنیم، mousedown اول می‌بندد و click بعدی دوباره بازش می‌کند.
      if (box.current && !box.current.contains(target) && !box.current.parentElement?.contains(target)) onClose()
    }
    document.addEventListener("mousedown", down)
    return () => document.removeEventListener("mousedown", down)
  }, [onClose])

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return
      // یک پله عقب در همان پاپ‌اور، و بستن فقط از سطح پرووایدرها.
      if (providerID) {
        setProviderID(null)
        setQuery("")
        return
      }
      onClose()
    }
    document.addEventListener("keydown", key)
    return () => document.removeEventListener("keydown", key)
  }, [onClose, providerID])

  const groups = useMemo(() => {
    const map = new Map<string, ModelInfo[]>()
    for (const m of models) {
      if (m.enabled === false) continue
      const list = map.get(m.providerID)
      if (list) list.push(m)
      else map.set(m.providerID, [m])
    }
    return Array.from(map, ([id, list]) => ({
      id,
      name: providerNames.get(id) || id,
      models: list,
    })).sort((a, b) => {
      // پرووایدر مدلِ فعلی اول می‌آید تا انتخاب دوباره یک کلیک کمتر بخواهد.
      const aCurrent = a.id === value?.providerID
      const bCurrent = b.id === value?.providerID
      if (aCurrent !== bCurrent) return aCurrent ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    // namesVersion عمداً در وابستگی‌هاست: providerNames خودش Map است و با تغییر
    // محتوا عوض نمی‌شود، پس بدون این شمارنده نام تازه‌وارد رندر نمی‌شد.
  }, [models, namesVersion, value?.providerID])

  const q = query.trim().toLowerCase()

  const visibleGroups = useMemo(() => {
    if (!q) return groups.map((g) => ({ ...g, count: g.models.length, nameHit: true }))
    return groups
      .map((g) => {
        const nameHit = `${g.name} ${g.id}`.toLowerCase().includes(q)
        const hits = g.models.filter((m) => modelMatches(m, q)).length
        return { ...g, nameHit, count: nameHit ? g.models.length : hits, hits }
      })
      .filter((g) => g.nameHit || g.hits > 0)
  }, [groups, q])

  const active = providerID ? groups.find((g) => g.id === providerID) ?? null : null

  // پرووایدری که مدل‌هایش با جست‌وجو نمی‌خوانند ولی نام خودش می‌خواند، همهٔ
  // مدل‌هایش را نشان می‌دهد؛ وگرنه فقط مدل‌های منطبق.
  const shownModels = useMemo(() => {
    if (!active) return []
    if (!q) return active.models
    if (`${active.name} ${active.id}`.toLowerCase().includes(q)) return active.models
    return active.models.filter((m) => modelMatches(m, q))
  }, [active, q])

  const isCurrent = (m: ModelInfo) => value?.providerID === m.providerID && value?.id === m.id

  return (
    <div className="model-pop" ref={box}>
      <div className="model-pop-head">
        {active && (
          <button
            type="button"
            className="model-back"
            onClick={() => {
              setProviderID(null)
              setQuery("")
              setExpanded(null)
            }}
            aria-label={t("Back")}
            title={t("Back")}
          >
            <span className="model-back-arrow">‹</span>
            <span className="model-back-name">{active.name}</span>
          </button>
        )}
        <input
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={active ? t("Search models…") : t("Search providers…")}
          aria-label={active ? t("Search models") : t("Search providers")}
        />
        <span className="model-count">{active ? shownModels.length : visibleGroups.length}</span>
      </div>

      {!active ? (
        <div className="model-list">
          {visibleGroups.length === 0 ? (
            <div className="model-empty">{t("No providers found")}</div>
          ) : (
            visibleGroups.map((g) => (
              <button
                key={g.id}
                type="button"
                className={`provider-row ${g.id === value?.providerID ? "current" : ""}`}
                onClick={() => {
                  setProviderID(g.id)
                  setExpanded(null)
                }}
              >
                <span className="mn">{g.name}</span>
                {g.name.toLowerCase() !== g.id.toLowerCase() && (
                  <span className="mm" dir="ltr">
                    {g.id}
                  </span>
                )}
                <span className="provider-count">{t("{n} models", { n: g.count })}</span>
                {g.id === value?.providerID && <span className="mcheck">✓</span>}
                <span className="provider-caret">›</span>
              </button>
            ))
          )}
        </div>
      ) : (
        <div className="model-list">
          {shownModels.length === 0 ? (
            <div className="model-empty">{t("No models found")}</div>
          ) : (
            shownModels.map((m) => {
              const id = m.id
              const variants = (m.variants ?? []).map((v) => v.id)
              const current = isCurrent(m)
              const open = expanded === id
              return (
                <div key={`${m.providerID}/${id}`} className={`model-row ${current ? "current" : ""}`}>
                  <button
                    type="button"
                    className="model-name"
                    onClick={() => {
                      if (variants.length) setExpanded(open ? null : id)
                      else onPick({ id, providerID: m.providerID })
                    }}
                  >
                    <span className="mn">{m.name}</span>
                    <span className="mm" dir="ltr">
                      {variants.length ? t("{n} levels", { n: variants.length }) : ""}
                    </span>
                    {current && <span className="mcheck">✓</span>}
                  </button>

                  {open && (
                    <div className="variant-row">
                      <button
                        type="button"
                        className={current && !value?.variant ? "on" : ""}
                        onClick={() => onPick({ id, providerID: m.providerID })}
                      >
                        {t("Default")}
                      </button>
                      {variants.map((v) => (
                        <button
                          key={v}
                          type="button"
                          className={current && value?.variant === v ? "on" : ""}
                          onClick={() => onPick({ id, providerID: m.providerID, variant: v })}
                        >
                          {v}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>
      )}
    </div>
  )
})
