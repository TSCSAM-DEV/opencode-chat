import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { appGet, appPost } from "../lib/api"
import { useI18n } from "../lib/i18n"
import { ConfirmDialog, CopyButton, StatusBadge, Switch, Toggle, copyToClipboard, type ConfirmRequest, type Tone } from "./RelayUi"

type DeployPlatform = "vercel" | "netlify" | "railway"

const CONTAINER_PLATFORMS = new Set<string>(["railway"])

type RelayOutcomeStats = {
  ok: number
  refused: number
  limited: number
  redirected: number
  failed: number
}

export type RelayEntry = {
  id: string
  name: string
  platform: DeployPlatform
  url: string
  region: string
  runtime: string
  buffered: boolean
  enabled: boolean
  status: string
  latency?: number
  lastError: string
  lastEgress: string
  lastInstance: string
  spentCount: number
  spentIps: string[]
  cooldownUntil: number
  exhaustedUntil: number
  stats: RelayOutcomeStats
  stats7d: RelayOutcomeStats
  stats30d: RelayOutcomeStats
}

type RelayEvent = {
  id: string
  time: number
  level: "info" | "warn" | "error"
  message: string
  relayId?: string
  egress?: string
}

export type RelayState = {
  enabled: boolean
  staleCode?: boolean
  active?: boolean
  activeId: string
  rotate: boolean
  exhaustedFailover: boolean
  allowDirect: boolean
  relayRotations: number
  providers: string[]
  originalUrls: Record<string, string>
  savedTokens: {
    vercel: boolean
    netlify: boolean
    railway: boolean
  }
  savedAccount: string
  lastRouteInfo?: {
    mode: string
    relayId: string
    relayName: string
    platform: string
    region: string
    egress: string
    status: number
    blocked: boolean
    blockedReason: string
    time: number
  }
  relays: RelayEntry[]
  events: RelayEvent[]
}

type PlanInspect = {
  plan: string
  team: string
  teams: number
  projects: number
  projectsMore: boolean
  limits: {
    regionsPerProject: number
    deploymentsPerDay: number
    projects: number | null
  }
}

type BatchJob = {
  region: string
  name: string
  status: "waiting" | "running" | "done" | "failed" | "skipped"
  detail?: string
}

// Vercel's own region list (vercel.com/docs/regions#region-list). A code that
// is not on it is refused by Vercel at deploy time: "tpe1" (Taipei) stood here
// and every deploy that ticked it failed with "Invalid region selector", so
// keep this table equal to Vercel's.
const VERCEL_REGIONS: { id: string; label: string }[] = [
  { id: "fra1", label: "Europe — Frankfurt" },
  { id: "cdg1", label: "Europe — Paris" },
  { id: "lhr1", label: "Europe — London" },
  { id: "dub1", label: "Europe — Dublin" },
  { id: "arn1", label: "Europe — Stockholm" },
  { id: "iad1", label: "US East — Washington" },
  { id: "sfo1", label: "US West — San Francisco" },
  { id: "pdx1", label: "US Northwest — Portland" },
  { id: "cle1", label: "US Central — Cleveland" },
  { id: "yul1", label: "Canada — Montreal" },
  { id: "gru1", label: "South America — São Paulo" },
  { id: "hnd1", label: "Asia — Tokyo" },
  { id: "kix1", label: "Asia — Osaka" },
  { id: "icn1", label: "Asia — Seoul" },
  { id: "sin1", label: "Asia — Singapore" },
  { id: "hkg1", label: "Asia — Hong Kong" },
  { id: "bom1", label: "Asia — Mumbai" },
  { id: "syd1", label: "Oceania — Sydney" },
  { id: "cpt1", label: "Africa — Cape Town" },
]

const RAILWAY_REGIONS: { id: string; label: string }[] = [
  { id: "iad", label: "US East — Virginia" },
  { id: "sfo", label: "US West — California" },
  { id: "pdx", label: "US West — Oregon" },
  { id: "ams", label: "Europe — Amsterdam" },
  { id: "sin", label: "Asia — Singapore" },
]

function regionLabel(id: string): string {
  return (
    VERCEL_REGIONS.find((r) => r.id === id)?.label ??
    RAILWAY_REGIONS.find((r) => r.id === id)?.label ??
    id
  )
}

function countryName(lang: string, code: string): string {
  try {
    return new Intl.DisplayNames([lang === "fa" ? "fa-IR" : "en-US"], { type: "region" }).of(code) ?? code
  } catch {
    return code
  }
}

const DEPLOY_HELP: Record<
  DeployPlatform,
  {
    label: string
    tokenUrl: string
    placeholder: string
    nameLabel: string
    what: string[]
    steps: string[]
    note: { tone: "good" | "warn"; text: string }
  }
> = {
  vercel: {
    label: "Vercel",
    tokenUrl: "https://vercel.com/account/tokens",
    placeholder: "vcp_...",
    nameLabel: "Project name (optional)",
    what: [
      "A lightweight serverless function is deployed to your Vercel account and routes AI model requests through Vercel's cloud servers.",
      "With the Bun runtime, every container has its own egress IP. As soon as a 429 (rate limit) response arrives, the container is recycled and immediately replaced by a fresh one with a new IP.",
      "A random secret is configured on the server during deployment so only your app can pass through this relay.",
    ],
    steps: [
      "Click “Create a token on Vercel” to open the Vercel account tokens page.",
      "Enter a name, set the scope to your personal account or team, and click Create.",
      "Copy the token, paste it below, tick the regions you want, and press deploy.",
    ],
    note: {
      tone: "good",
      text: "The main recommendation for OpenCode Free: Vercel relays with the Bun runtime have a fully compatible TLS fingerprint and can recycle containers to mint fresh egress IPs in the same region.",
    },
  },
  netlify: {
    label: "Netlify",
    tokenUrl: "https://app.netlify.com/user/applications#personal-access-tokens",
    placeholder: "nfp_...",
    nameLabel: "Site name (optional)",
    what: [
      "A small site containing a Netlify Function is created in your Netlify account.",
      "This relay arranges the TLS cipher order like Bun so it can pass the OpenCode Free firewall check.",
      "Every reply is fully buffered: the whole answer is collected first and only then sent, so the model's reply appears all at once after a few seconds. Netlify only streams when a function returns a Response with a ReadableStream body, and functions uploaded through the API run in Lambda compatibility mode, which only understands exports.handler. Streaming is therefore not available on this path.",
      "The function runs in one fixed region (US East, Ohio). Choosing a region is a Pro and Enterprise feature, and even then a function runs in exactly one region, so several exits are impossible here.",
      "The relay has no ping and no rotation, so this page cannot show its exit IP and cannot mint a new one. It moves the traffic off your own address once and that is all.",
    ],
    steps: [
      "Click “Create a token on Netlify” to open the Personal access tokens section.",
      "Click New access token, write a description, and press Generate token.",
      "Copy the token and enter it below.",
    ],
    note: {
      tone: "warn",
      text: "A backup only: one fixed region, buffered replies, no IP rotation and no exit IP readout. Use Vercel when you need several locations or streaming.",
    },
  },
  railway: {
    label: "Railway",
    tokenUrl: "https://railway.com/account/tokens",
    placeholder: "Railway account token",
    nameLabel: "Service name (optional)",
    what: [
      "A project, a service and a public domain are created in your Railway account, and the relay code is uploaded as a gzipped archive — the same thing the Railway CLI does, so no git repository is needed.",
      "The relay runs as a long-running container and streams responses as they arrive.",
      "The TLS cipher order is arranged like Bun, so OpenCode Free accepts this relay too.",
    ],
    steps: [
      "Open the account tokens page and create a token (an account or workspace token, not a project token).",
      "Copy the token and paste it below.",
      "Press deploy; the project, service and domain are created and the relay is uploaded.",
    ],
    note: {
      tone: "good",
      text: "Railway's free plan puts a service to sleep after a few minutes of inactivity, so the first request after a pause is slower while the container wakes up.",
    },
  },
}

const KNOWN_PROVIDERS: { id: string; label: string; desc: string }[] = [
  { id: "opencode", label: "OpenCode Zen / Free", desc: "OpenCode's free and built-in models (cloud relay)" },
]


type PoolTab = "pool" | "routing" | "deploy"
type StatusFilter = "all" | "healthy" | "limited" | "errors" | "disabled"
const STATUS_FILTERS: StatusFilter[] = ["all", "healthy", "limited", "errors", "disabled"]
const PLATFORM_ORDER: DeployPlatform[] = ["vercel", "netlify", "railway"]

type TranslateFn = (text: string, vars?: Record<string, string | number>) => string

type RelayHealth = {
  kind: StatusFilter | "untested" | "testing"
  tone: Tone
  label: string
  title: string
  // While this is in the future the relay is parked as limited.
  until: number
}

// How a relay is doing right now, in one place, so the row badge, the filters
// and the summary counts can never disagree.
function relayHealth(r: RelayEntry, t: TranslateFn, num: (n: number) => string): RelayHealth {
  const until = Math.max(r.exhaustedUntil || 0, r.cooldownUntil || 0)
  if (r.enabled === false) return { kind: "disabled", tone: "muted", label: t("Disabled"), title: t("Disabled"), until: 0 }
  if (until > Date.now()) {
    const mins = Math.ceil(Math.max(0, until - Date.now()) / 60000)
    const left = mins <= 1 ? t("Less than a minute") : t("{n} minutes", { n: num(mins) })
    return { kind: "limited", tone: "warn", label: t("HTTP 429"), title: t("Limited for {time}", { time: left }), until }
  }
  if (r.status === "healthy") return { kind: "healthy", tone: "ok", label: t("Ready"), title: t("Healthy and ready"), until: 0 }
  if (r.status === "HTTP 429") {
    return {
      kind: "limited",
      tone: "warn",
      label: t("HTTP 429"),
      title: t("The last model call through this relay was rate limited."),
      until: 0,
    }
  }
  if (r.status === "untested") return { kind: "untested", tone: "muted", label: t("Untested"), title: t("Untested"), until: 0 }
  // The server marks a relay "testing" from the moment its test starts until
  // the model has answered, so a relay is never shown Ready in between.
  if (r.status === "testing") return { kind: "testing", tone: "muted", label: t("Testing…"), title: t("Testing this relay now: the result shows when the model has answered."), until: 0 }
  const detail = /^HTTP \d+$/.test(r.status) ? r.status : ""
  return { kind: "errors", tone: "danger", label: detail || t("Error"), title: r.status, until: 0 }
}

// Green under 300 ms, amber under 1000 ms, red from 1000 ms.
function latencyTone(ms: number | undefined): Tone | "none" {
  if (typeof ms !== "number") return "none"
  if (ms < 300) return "ok"
  if (ms < 1000) return "warn"
  return "danger"
}

function platformLabel(platform: DeployPlatform, t: TranslateFn): string {
  switch (platform) {
    case "vercel":
      return t("Vercel")
    case "netlify":
      return t("Netlify")
    default:
      return t("Railway")
  }
}

// What each provider card on the Deploy tab says. The deploy dialog itself
// keeps the full explanation.
const DEPLOY_CARDS: { platform: DeployPlatform; tag: string; tone: "good" | "warn"; points: string[] }[] = [
  {
    platform: "vercel",
    tag: "Recommended",
    tone: "good",
    points: [
      "A function with the Bun runtime, so every container has its own egress IP.",
      "On a 429 the container is recycled and the request retried with a fresh IP.",
      "19 regions; several can be deployed in one run.",
    ],
  },
  {
    platform: "netlify",
    tag: "Backup",
    tone: "warn",
    points: [
      "One fixed region; choosing a region needs a paid plan.",
      "Replies are buffered, so the whole answer arrives at once.",
      "No exit IP readout and no rotation.",
    ],
  },
  {
    platform: "railway",
    tag: "Container",
    tone: "good",
    points: [
      "A long-running container that streams as the answer arrives.",
      "Uploaded through the API; no git repository needed.",
      "Sleeps after inactivity on the free plan, so the first request is slower.",
    ],
  },
]

export function Relays({
  fullPage = false,
  onBack,
  onOpenFullPage,
  onChanged,
}: {
  fullPage?: boolean
  onBack?: () => void
  onOpenFullPage?: () => void
  onChanged?: () => void
}) {
  const { t, num, lang } = useI18n()
  const [state, setState] = useState<RelayState | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [warning, setWarning] = useState<string | null>(null)
  const [statsWindow, setStatsWindow] = useState<7 | 30>(7)
  const [restarting, setRestarting] = useState(false)
  // Relays ticked for a bulk action.
  const [selected, setSelected] = useState<string[]>([])
  // Progress of a collective test while it runs.
  const [testProgress, setTestProgress] = useState<{ done: number; total: number } | null>(null)
  // Dashboard-only state: which tab is open and how the pool is narrowed.
  const [tab, setTab] = useState<PoolTab>("pool")
  const [query, setQuery] = useState("")
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all")
  const [providerFilter, setProviderFilter] = useState<DeployPlatform | "all">("all")
  const [expanded, setExpanded] = useState<string | null>(null)
  const [menuOpen, setMenuOpen] = useState<string | null>(null)
  const [alertExpanded, setAlertExpanded] = useState(false)
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null)

  const [deployModalPlatform, setDeployModalPlatform] = useState<DeployPlatform | null>(null)

  const formatRemaining = (untilMs: number) => {
    const diff = Math.max(0, untilMs - Date.now())
    const mins = Math.ceil(diff / 60000)
    if (mins <= 1) return t("Less than a minute")
    return t("{n} minutes", { n: num(mins) })
  }

  const load = useCallback(async () => {
    try {
      const s = await appGet<RelayState>("/app/relays")
      setState(s)
    } catch (e: any) {
      setError(e.message || String(e))
    }
  }, [])

  useEffect(() => {
    void load()
    const timer = setInterval(() => {
      void load()
    }, 8000)
    return () => clearInterval(timer)
  }, [load])

  // While a test (single or collective) runs, refresh every second: the server
  // marks each relay "testing" for the duration, so the row shows that instead
  // of the relay's old status until its own answer arrives.
  useEffect(() => {
    if (!busy?.startsWith("test") || busy === "test-all") return
    const timer = setInterval(() => {
      void load()
    }, 1000)
    return () => clearInterval(timer)
  }, [busy, load])
  useEffect(() => {
    if (busy !== "test-all") return
    const timer = setInterval(() => {
      void load()
    }, 1000)
    return () => clearInterval(timer)
  }, [busy, load])

  // A relay that disappeared (deleted here or elsewhere) leaves the selection.
  useEffect(() => {
    setSelected((prev) => {
      const alive = new Set((state?.relays ?? []).map((r) => r.id))
      const next = prev.filter((id) => alive.has(id))
      return next.length === prev.length ? prev : next
    })
  }, [state])

  const restartPanel = async () => {
    if (restarting) return
    setRestarting(true)
    setError(null)
    setWarning(null)
    setNotice(null)
    let accepted = false
    try {
      const res = await fetch("/app/panel/restart", {
        method: "POST",
        headers: { "content-type": "application/json", "x-opencode-chat": "1" },
        body: "{}",
      })
      const data = await res.json().catch(() => null)
      accepted = Boolean(res.ok && data?.restarting)
    } catch {
      accepted = true
    }
    if (!accepted) {
      setRestarting(false)
      setError(t("This running panel is older than this button, so it cannot restart itself. Close it once with Exit and open it again; after that the button works."))
      return
    }
    const deadline = Date.now() + 90_000
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 700))
      try {
        const res = await fetch("/__ping", { signal: AbortSignal.timeout(1500) })
        if (res.ok) {
          window.location.reload()
          return
        }
      } catch {}
    }
    setRestarting(false)
    setError(t("The panel did not come back in time. Close it with Exit and open it again."))
  }

  const updateConfig = async (patch: Record<string, unknown>) => {
    setBusy("config")
    setError(null)
    try {
      const next = await appPost<RelayState>("/app/relays/config", patch)
      setState(next)
      onChanged?.()
    } catch (e: any) {
      setError(e.message || String(e))
    } finally {
      setBusy(null)
    }
  }

  const handleTestRelay = async (id: string) => {
    setBusy(`test:${id}`)
    setError(null)
    setWarning(null)
    setNotice(null)
    try {
      const res = await appPost<{
        ok: boolean
        latency?: number
        egress?: string
        error?: string
        inference?: {
          ok: boolean
          status: number
          ms: number
          model: string
          reply: string
          error: string
          // How many instances were tried before one answered (or none did).
          attempts?: number
          rotated?: boolean
        }
        testModel?: string
        testReasoningEffort?: string
        state: RelayState
      }>("/app/relays/test", { id })
      setState(res.state)
      if (res.ok) {
        // The test also ran a real model call through the relay; say which
        // model answered and what it replied. A relay is a function whose
        // fresh instance can land on a rate-limited address, so when it took
        // more than one instance, say that too instead of letting the test
        // look like it passed on the first try.
        const modelPart = res.inference
          ? ` — ${res.inference.attempts && res.inference.attempts > 1 ? t("Limited address, a fresh instance answered ({n} attempts) — ", { n: num(res.inference.attempts) }) : ""}${t("Model {model} answered through this relay ({ms}ms)", {
              model: res.inference.model,
              ms: num(res.inference.ms),
            })}${res.inference.reply ? ` — ${t("Model reply: {reply}", { reply: res.inference.reply })}` : ""}`
          : ""
        const method = t("Test message sent with {model}{variant}", {
          model: res.testModel || res.inference?.model || "",
          variant: res.testReasoningEffort ? ` · ${res.testReasoningEffort}` : "",
        })
        setNotice(
          `${t("Relay connection test succeeded ({latency}ms)", { latency: num(res.latency ?? 0) })}${
            res.egress ? ` — ${t("Egress IP: {ip}", { ip: res.egress })}` : ""
          }${modelPart} — ${method}`,
        )
      } else if (res.inference) {
        setError(
          `${t("The relay is reachable, but no model answered through it: {error}", { error: res.error || "" })} — ${t("Test message sent with {model}{variant}", {
            model: res.testModel || res.inference.model || "",
            variant: res.testReasoningEffort ? ` · ${res.testReasoningEffort}` : "",
          })}`,
        )
      } else {
        setError(res.error || t("The relay returned an invalid response."))
      }
    } catch (e: any) {
      setError(e.message || String(e))
      void load()
    } finally {
      setBusy(null)
    }
  }

  const handleRecycleRelay = async (id: string) => {
    setBusy(`recycle:${id}`)
    setError(null)
    setWarning(null)
    setNotice(null)
    try {
      const res = await appPost<{ ok: boolean; egress?: string; instance?: string; state: RelayState }>(
        "/app/relays/recycle",
        { id },
      )
      setState(res.state)
      if (res.ok) {
        setNotice(`${t("Relay container recycled and a new egress IP was assigned")}${res.egress ? `: ${res.egress}` : ""}`)
      } else {
        setNotice(t("Recycle requested; the fresh container will take over on the next request."))
      }
    } catch (e: any) {
      setError(e.message || String(e))
    } finally {
      setBusy(null)
    }
  }

  // Tests every relay with the full test (reachability plus a real model
  // call), three at a time so a pool of many relays does not take minutes.
  // The button shows how far the run is, and the summary says how many relays
  // are healthy, reachable-but-limited or failing, naming the unhealthy ones.
  const handleTestAll = async () => {
    const relays = state?.relays ?? []
    if (!relays.length) return
    setBusy("test-all")
    setError(null)
    setWarning(null)
    setNotice(null)
    setTestProgress({ done: 0, total: relays.length })
    const outcome: { label: string; ok: boolean; limited: boolean }[] = []
    let cursor = 0
    let done = 0
    const worker = async () => {
      for (;;) {
        const index = cursor++
        if (index >= relays.length) return
        const relay = relays[index]
        try {
          const res = await appPost<{ ok: boolean; inference?: { status: number }; error?: string; state: RelayState }>(
            "/app/relays/test",
            { id: relay.id },
          )
          setState(res.state)
          outcome.push({ label: relay.region || relay.name, ok: Boolean(res.ok), limited: !res.ok && res.inference?.status === 429 })
        } catch {
          outcome.push({ label: relay.region || relay.name, ok: false, limited: false })
        } finally {
          done += 1
          setTestProgress({ done, total: relays.length })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, relays.length) }, () => worker()))
    setTestProgress(null)
    setBusy(null)
    const ok = outcome.filter((o) => o.ok).length
    const limited = outcome.filter((o) => o.limited).length
    const failed = outcome.length - ok - limited
    const unhealthy = outcome.filter((o) => !o.ok).map((o) => o.label)
    const summary = `${t("Collective test finished: {ok} healthy, {limited} reachable but model limited, {failed} failed.", {
      ok: num(ok),
      limited: num(limited),
      failed: num(failed),
    })}${unhealthy.length ? ` ${t("Not healthy: {names}", { names: unhealthy.join(lang === "fa" ? "، " : ", ") })}` : ""}`
    // A pool where some relay is not healthy is a warning, not a success note.
    if (unhealthy.length) setWarning(summary)
    else setNotice(summary)
  }

  // Deletes are asked for in a dialog; the action underneath is the same as
  // it was: the platform copy goes first and a refused relay stays listed.
  const deleteRelayNow = async (id: string) => {
    setBusy(`delete:${id}`)
    setError(null)
    setWarning(null)
    setNotice(null)
    try {
      const res = await appPost<{
        ok: boolean
        removed?: { removed: boolean; skipped: string; platform: string; name: string }
        state: RelayState
      }>("/app/relays/delete", { id })
      setState(res.state)
      onChanged?.()
      if (res.removed?.removed) {
        setNotice(t("Relay \"{name}\" was deleted here and on {platform}.", { name: res.removed.name, platform: res.removed.platform }))
      } else if (res.removed?.skipped) {
        setNotice(
          t("Relay \"{name}\" was removed from this list. The platform copy was left alone: {reason}.", {
            name: res.removed.name,
            reason: res.removed.skipped,
          }),
        )
      }
    } catch (e: any) {
      setError(e.message || String(e))
    } finally {
      setBusy(null)
    }
  }

  const askDeleteRelay = (r: RelayEntry) =>
    setConfirm({
      title: t("Delete relay"),
      message: t("Delete relay \"{name}\"? It is removed from this list and deleted on the platform, so the Worker or container stops and no longer counts against your quota. This cannot be undone.", {
        name: r.name,
      }),
      confirmLabel: t("Delete"),
      run: () => deleteRelayNow(r.id),
    })

  const toggleSelected = (id: string) =>
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))

  // Ticks or unticks a set of relays (the ones matching the filters).
  const toggleSelectAll = (ids: string[]) => {
    const allIn = ids.length > 0 && ids.every((id) => selected.includes(id))
    setSelected(allIn ? selected.filter((id) => !ids.includes(id)) : [...new Set([...selected, ...ids])])
  }

  // One request for several relays. Each takes the single-delete path on the
  // server (platform copy first); a relay whose provider refuses stays listed
  // and stays selected, so it can be retried.
  const deleteMany = async (ids: string[]) => {
    setBusy("delete-batch")
    setError(null)
    setWarning(null)
    setNotice(null)
    try {
      const res = await appPost<{
        ok: boolean
        results: {
          deleted: { id: string; name: string; platform: string; removed: boolean; skipped: string }[]
          failed: { id: string; name: string; error: string }[]
        }
        state: RelayState
      }>("/app/relays/delete-batch", { ids })
      setState(res.state)
      onChanged?.()
      setSelected(res.results.failed.map((f) => f.id))
      const onPlatform = res.results.deleted.filter((r) => r.removed).length
      if (res.results.deleted.length > 0) {
        setNotice(
          onPlatform === res.results.deleted.length
            ? t("{n} relay(s) deleted here and on their platforms.", { n: num(res.results.deleted.length) })
            : t("{n} relay(s) removed from this list; {k} of them were also deleted on their platforms.", {
                n: num(res.results.deleted.length),
                k: num(onPlatform),
              }),
        )
      }
      if (res.results.failed.length > 0) {
        // Some relays stayed listed for a retry, so this is a warning, not a failure.
        setWarning(
          `${t("{n} relay(s) were not deleted. They stay in the list so you can retry:", {
            n: num(res.results.failed.length),
          })} ${res.results.failed.map((f) => `${f.name}: ${f.error}`).join(" | ")}`,
        )
      }
    } catch (e: any) {
      setError(e.message || String(e))
    } finally {
      setBusy(null)
    }
  }

  const askDeleteSelected = () => {
    if (!selected.length) return
    setConfirm({
      title: t("Delete selected relays"),
      message: t("Delete {n} relay(s)? Each one is removed from this list and deleted on its platform, so the Worker or container stops and no longer counts against your quota. This cannot be undone.", {
        n: num(selected.length),
      }),
      confirmLabel: t("Delete selected"),
      run: () => deleteMany(selected),
    })
  }

  const askDeleteAll = () => {
    const ids = (state?.relays ?? []).map((r) => r.id)
    if (!ids.length) return
    setConfirm({
      title: t("Delete all relays"),
      message: t("Delete all {n} relay(s)? Every relay is removed from this list and deleted on its platform, so nothing keeps running against your quota. Requests then go through the direct connection only. This cannot be undone.", {
        n: num(ids.length),
      }),
      confirmLabel: t("Delete all relays"),
      run: () => deleteMany(ids),
    })
  }

  const closeConfirm = useCallback(() => setConfirm(null), [])

  // Per-relay switches. Enabling and clearing a limit are two actions: the old
  // "Clear limit" button also flipped the enabled flag, so clearing the limit
  // of a running relay silently disabled it.
  const setRelayEnabled = (id: string, enabled: boolean) => updateConfig({ relayToggle: { id, enabled } })
  const clearRelayLimit = (id: string) => updateConfig({ relayToggle: { id, clearCooldown: true } })

  // Enables or disables every ticked relay through the same per-relay switch.
  const setSelectedEnabled = async (enabled: boolean) => {
    const ids = selected
    if (!ids.length) return
    setBusy("bulk-config")
    setError(null)
    setWarning(null)
    setNotice(null)
    let changed = 0
    try {
      for (const id of ids) {
        const relay = state?.relays.find((r) => r.id === id)
        if (!relay || relay.enabled === enabled) continue
        const next = await appPost<RelayState>("/app/relays/config", { relayToggle: { id, enabled } })
        setState(next)
        changed += 1
      }
      onChanged?.()
      setNotice(enabled ? t("{n} relay(s) enabled.", { n: num(changed) }) : t("{n} relay(s) disabled.", { n: num(changed) }))
    } catch (e: any) {
      setError(e.message || String(e))
      void load()
    } finally {
      setBusy(null)
    }
  }

  const toggleProvider = (providerId: string) => {
    if (!state) return
    const current = state.providers || []
    const next = current.includes(providerId)
      ? current.filter((x) => x !== providerId)
      : [...current, providerId]
    void updateConfig({ providers: next })
  }

  const copyText = async (text: string) => {
    if (await copyToClipboard(text)) setNotice(t("Copied to clipboard."))
    else setError(t("The clipboard is not available in this browser."))
  }

  const deployedVercelRegions = useMemo(() => {
    const s = new Set<string>()
    for (const r of state?.relays || []) {
      if (r.platform === "vercel" && r.region) s.add(r.region)
    }
    return s
  }, [state?.relays])

  const deployedRailwayRegions = useMemo(() => {
    const s = new Set<string>()
    for (const r of state?.relays || []) {
      if (r.platform === "railway" && r.region) s.add(r.region)
    }
    return s
  }, [state?.relays])

  // An open row menu closes on an outside click or Escape. Listening starts on
  // the next tick so the click that opened the menu does not close it again.
  useEffect(() => {
    if (!menuOpen) return
    const onDown = () => setMenuOpen(null)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(null)
    }
    const timer = setTimeout(() => {
      document.addEventListener("click", onDown)
      document.addEventListener("keydown", onKey)
    }, 0)
    return () => {
      clearTimeout(timer)
      document.removeEventListener("click", onDown)
      document.removeEventListener("keydown", onKey)
    }
  }, [menuOpen])

  // A new message starts collapsed.
  useEffect(() => {
    setAlertExpanded(false)
  }, [error, warning, notice])

  if (!state) {
    return (
      <div className={fullPage ? "relays-page" : "relays-embedded"}>
        <div className="settings-loading">{t("Loading relay status…")}</div>
      </div>
    )
  }

  const totals = state.relays.reduce(
    (acc, r) => {
      const row = statsWindow === 7 ? r.stats7d || r.stats : r.stats30d || r.stats
      acc.ok += row?.ok || 0
      acc.refused += row?.refused || 0
      acc.redirected += row?.redirected || 0
      acc.failed += row?.failed || 0
      acc.limited += row?.limited || 0
      return acc
    },
    { ok: 0, refused: 0, redirected: 0, failed: 0, limited: 0 },
  )
  const routeRowCount = state.relays.length + 1
  const lastRoute = state.lastRouteInfo
  const directActive = state.activeId === "direct" && !state.rotate
  const availableRelays = state.relays.filter((r) => r.enabled !== false).length
  const relayActive = Boolean(state.enabled && availableRelays > 0)
  const healthOf = (r: RelayEntry) => relayHealth(r, t, num)
  const canRotate = (r: RelayEntry) =>
    r.platform === "vercel" || r.runtime === "bun" || CONTAINER_PLATFORMS.has(r.platform)

  const counts: Record<StatusFilter, number> = { all: state.relays.length, healthy: 0, limited: 0, errors: 0, disabled: 0 }
  for (const r of state.relays) {
    const kind = healthOf(r).kind
    if (kind === "testing") continue
    counts[kind === "untested" ? "errors" : kind] += 1
  }

  const needle = query.trim().toLowerCase()
  const visible = state.relays.filter((r) => {
    if (providerFilter !== "all" && r.platform !== providerFilter) return false
    const kind = healthOf(r).kind
    if (statusFilter === "healthy" && kind !== "healthy") return false
    if (statusFilter === "limited" && kind !== "limited") return false
    if (statusFilter === "errors" && kind !== "errors" && kind !== "untested" && kind !== "testing") return false
    if (statusFilter === "disabled" && kind !== "disabled") return false
    if (!needle) return true
    return [r.name, r.region, r.lastEgress, r.url, r.platform].some((v) => String(v || "").toLowerCase().includes(needle))
  })
  const visibleIds = visible.map((r) => r.id)
  const allVisibleSelected = visibleIds.length > 0 && visibleIds.every((id) => selected.includes(id))
  const someVisibleSelected = visibleIds.some((id) => selected.includes(id))
  const filtersActive = Boolean(needle) || statusFilter !== "all" || providerFilter !== "all"
  const clearFilters = () => {
    setQuery("")
    setStatusFilter("all")
    setProviderFilter("all")
  }

  const activeRoute = (() => {
    if (state.rotate) {
      return {
        name: t("Automatic rotation"),
        tone: "info" as Tone,
        detail: t("Each new request goes to the next route: cloud relays and the direct connection."),
      }
    }
    if (state.activeId === "direct") {
      return {
        name: t("Direct connection"),
        tone: (state.allowDirect ? "ok" : "muted") as Tone,
        detail: t("System internet connection; no relay in between."),
      }
    }
    const relay = state.relays.find((r) => r.id === state.activeId)
    if (relay) {
      const health = healthOf(relay)
      return { name: relay.name, tone: health.tone, detail: health.title }
    }
    return { name: t("Automatic"), tone: "info" as Tone, detail: t("The first healthy route in the pool is used.") }
  })()

  const httpOf = (status: number) => (status ? `HTTP ${num(status)}` : "")
  const lastRouteText =
    lastRoute?.mode === "direct"
      ? t("Last request: {route}", { route: `${t("Direct connection")}${lastRoute.status ? ` · ${httpOf(lastRoute.status)}` : ""}` })
      : lastRoute?.mode === "relay"
        ? t("Last request: {route}", {
            route: `${lastRoute.relayName || lastRoute.platform || t("Relay")}${lastRoute.status ? ` · ${httpOf(lastRoute.status)}` : ""}`,
          })
        : lastRoute?.mode === "blocked"
          ? t("Last request: {route}", { route: t("Blocked") })
          : t("No request routed yet")

  // The Active route card leads to the route itself: its row on the pool tab,
  // or the routing settings when the app rotates.
  const focusActiveRoute = () => {
    clearFilters()
    if (state.rotate) {
      setTab("routing")
      return
    }
    if (state.activeId && state.activeId !== "direct") setExpanded(state.activeId)
  }

  const alertMessage = error || warning || notice
  const selectAllRef = (el: HTMLInputElement | null) => {
    if (el) el.indeterminate = someVisibleSelected && !allVisibleSelected
  }

  const statusLabel: Record<StatusFilter, string> = {
    all: t("All"),
    healthy: t("Healthy"),
    limited: t("HTTP 429"),
    errors: t("Errors"),
    disabled: t("Disabled"),
  }

  return (
    <div className={fullPage ? "relays-page rx" : "relays-embedded rx"}>
      {/* Header: back link, title, the relay-system switch and the deploy action */}
      <header className="rx-header">
        <div className="rx-header-main">
          {fullPage && onBack && (
            <button type="button" className="rx-back" onClick={onBack}>
              <span aria-hidden="true">←</span> {t("Back to chat")}
            </button>
          )}
          <div className="rx-title-block">
            <h2 className="rx-title">{t("Relays & IP Rotation")}</h2>
            <p className="rx-subtitle">
              {t("Send OpenCode traffic through the direct connection or your own cloud relays; on HTTP 429 the route is rotated and retried with a fresh egress IP.")}
            </p>
          </div>
        </div>
        <div className="rx-header-actions">
          {!fullPage && onOpenFullPage && (
            <button type="button" className="btn btn-sm" onClick={onOpenFullPage}>
              {t("Open full page ↗")}
            </button>
          )}
          <div
            className={`rx-master ${relayActive ? "is-on" : "is-off"}`}
            title={availableRelays === 0 ? t("Add a relay first to enable relay routing") : undefined}
          >
            <span className="rx-master-label">{t("Relay system")}</span>
            <Switch
              checked={relayActive}
              disabled={busy === "config" || availableRelays === 0}
              onChange={(v) => void updateConfig({ enabled: v })}
              label={t("Relay system")}
            />
            <span className="rx-master-state">
              {relayActive ? t("On") : availableRelays === 0 ? t("Add a relay") : t("Off")}
            </span>
          </div>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => setTab("deploy")}>
            {t("+ Deploy Relay")}
          </button>
        </div>
      </header>

      {/* Alerts: one slim line, the full text on request */}
      {state.staleCode && (
        <div className="rx-alert is-warn">
          <span className="rx-alert-text">{t("The relay code on disk is newer than this running panel, so the changes are not active yet. Restart the panel to load them.")}</span>
          <button type="button" className="btn btn-sm" disabled={restarting} onClick={() => void restartPanel()}>
            {restarting ? t("Restarting…") : t("Restart panel")}
          </button>
        </div>
      )}
      {alertMessage && (
        <div className={`rx-alert ${error ? "is-danger" : warning ? "is-warn" : "is-ok"}`}>
          <span className={`rx-alert-text ${alertExpanded ? "is-expanded" : ""}`} dir="auto">
            {error ? "⚠" : warning ? "⚠" : "✓"} {alertMessage}
          </span>
          {alertMessage.length > 120 && (
            <button type="button" className="rx-alert-toggle" onClick={() => setAlertExpanded((v) => !v)}>
              {alertExpanded ? t("Hide details") : t("Details")}
            </button>
          )}
          <button
            type="button"
            className="relay-alert-close"
            aria-label={t("Close")}
            onClick={() => {
              setError(null)
              setWarning(null)
              setNotice(null)
            }}
          >
            ✕
          </button>
        </div>
      )}

      {/* Health strip: the numbers double as filters for the pool */}
      <div className="rx-kpis">
        <button
          type="button"
          className={`rx-kpi ${!filtersActive ? "is-active" : ""}`}
          onClick={() => {
            setTab("pool")
            clearFilters()
          }}
        >
          <span className="rx-kpi-label">{t("Total relays")}</span>
          <span className="rx-kpi-value">{num(state.relays.length)}</span>
          <span className="rx-kpi-sub">{t("+ direct connection")}</span>
        </button>
        <button
          type="button"
          className={`rx-kpi ${statusFilter === "healthy" ? "is-active" : ""}`}
          onClick={() => {
            setTab("pool")
            setStatusFilter("healthy")
          }}
        >
          <span className="rx-kpi-label">
            <span className="rx-dot is-ok" aria-hidden="true" /> {t("Healthy / Ready")}
          </span>
          <span className="rx-kpi-value">{num(counts.healthy)}</span>
          <span className="rx-kpi-sub">{t("of {n} relays", { n: num(state.relays.length) })}</span>
        </button>
        <button
          type="button"
          className={`rx-kpi ${statusFilter === "limited" || statusFilter === "errors" ? "is-active" : ""}`}
          onClick={() => {
            setTab("pool")
            setStatusFilter(counts.limited > 0 ? "limited" : "errors")
          }}
        >
          <span className="rx-kpi-label">
            <span className={`rx-dot ${counts.limited + counts.errors > 0 ? "is-warn" : "is-muted"}`} aria-hidden="true" />{" "}
            {t("Rate-limited (429) / Error")}
          </span>
          <span className="rx-kpi-value">{num(counts.limited + counts.errors)}</span>
          <span className="rx-kpi-sub">
            {t("{limited} limited · {errors} with errors", { limited: num(counts.limited), errors: num(counts.errors) })}
          </span>
        </button>
        <button type="button" className="rx-kpi is-route" onClick={focusActiveRoute} title={activeRoute.detail}>
          <span className="rx-kpi-label">{t("Active route")}</span>
          <span className="rx-kpi-value is-text">
            <span className={`rx-dot is-${activeRoute.tone}`} aria-hidden="true" />
            <span dir="auto">{activeRoute.name}</span>
          </span>
          <span className="rx-kpi-sub" dir="auto">
            {lastRouteText}
          </span>
        </button>
      </div>

      <nav className="rx-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "pool"}
          className={`rx-tab ${tab === "pool" ? "is-active" : ""}`}
          onClick={() => setTab("pool")}
        >
          {t("Relay Pool")}
          <span className="rx-tab-badge">{num(state.relays.length)}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "routing"}
          className={`rx-tab ${tab === "routing" ? "is-active" : ""}`}
          onClick={() => setTab("routing")}
        >
          {t("Routing & Failover")}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "deploy"}
          className={`rx-tab ${tab === "deploy" ? "is-active" : ""}`}
          onClick={() => setTab("deploy")}
        >
          {t("Deploy Relay")}
        </button>
      </nav>

      {tab === "pool" && (
        <section className="rx-panel" role="tabpanel">
          {/* Toolbar: search, status and provider filters, then the actions */}
          <div className="rx-toolbar">
            <label className="rx-search">
              <span aria-hidden="true">⌕</span>
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("Search by name, region, IP or URL")}
                aria-label={t("Search")}
              />
            </label>
            <div className="rx-pills" role="group" aria-label={t("Status")}>
              {STATUS_FILTERS.map((f) => (
                <button
                  key={f}
                  type="button"
                  className={`rx-pill ${statusFilter === f ? "is-active" : ""}`}
                  onClick={() => setStatusFilter(f)}
                >
                  {statusLabel[f]}
                  <span className="rx-pill-count">{num(counts[f])}</span>
                </button>
              ))}
            </div>
            <select
              className="settings-input rx-select"
              value={providerFilter}
              onChange={(e) => setProviderFilter(e.target.value as DeployPlatform | "all")}
              aria-label={t("Provider")}
            >
              <option value="all">{t("All providers")}</option>
              {PLATFORM_ORDER.map((p) => (
                <option key={p} value={p}>
                  {platformLabel(p, t)}
                </option>
              ))}
            </select>
            <div className="rx-toolbar-actions">
              <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={() => void load()}>
                {t("Refresh")}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy !== null || state.relays.length === 0}
                onClick={() => void handleTestAll()}
                title={t("Runs the full test on every relay: reachability plus a real model call")}
              >
                {busy === "test-all"
                  ? t("Testing {done} of {total}…", { done: num(testProgress?.done ?? 0), total: num(testProgress?.total ?? 0) })
                  : t("Test All")}
              </button>
              <div className="rx-menu-wrap">
                <button
                  type="button"
                  className="rx-icon-btn"
                  aria-haspopup="menu"
                  aria-expanded={menuOpen === "toolbar"}
                  aria-label={t("More actions")}
                  title={t("More actions")}
                  disabled={busy !== null}
                  onClick={(e) => {
                    e.stopPropagation()
                    setMenuOpen(menuOpen === "toolbar" ? null : "toolbar")
                  }}
                >
                  ⋯
                </button>
                {menuOpen === "toolbar" && (
                  <div className="rx-menu" role="menu">
                    <button
                      type="button"
                      className="rx-menu-item is-danger"
                      role="menuitem"
                      disabled={state.relays.length === 0}
                      onClick={() => {
                        setMenuOpen(null)
                        askDeleteAll()
                      }}
                    >
                      {t("Delete all relays")}…
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Bulk actions appear only when something is ticked */}
          {selected.length > 0 && (
            <div className="rx-bulkbar">
              <span className="rx-bulk-count">{t("{n} selected", { n: num(selected.length) })}</span>
              <button
                type="button"
                className="btn btn-xs"
                disabled={busy !== null || visibleIds.length === 0}
                onClick={() => toggleSelectAll(visibleIds)}
              >
                {allVisibleSelected ? t("Deselect all matching") : t("Select all matching")}
              </button>
              <button type="button" className="btn btn-xs" disabled={busy !== null} onClick={() => void setSelectedEnabled(true)}>
                {t("Enable selected")}
              </button>
              <button type="button" className="btn btn-xs" disabled={busy !== null} onClick={() => void setSelectedEnabled(false)}>
                {t("Disable selected")}
              </button>
              <button
                type="button"
                className="btn btn-xs btn-danger"
                disabled={busy !== null}
                onClick={() => {
                  setTab("pool")
                  askDeleteSelected()
                }}
              >
                {busy === "delete-batch" ? t("Deleting…") : t("Delete selected ({n})", { n: num(selected.length) })}
              </button>
              <button
                type="button"
                className="rx-bulk-clear"
                aria-label={t("Clear selection")}
                title={t("Clear selection")}
                disabled={busy !== null}
                onClick={() => setSelected([])}
              >
                ✕
              </button>
            </div>
          )}

          {/* Pool rows: the direct route pinned on top, then the cloud relays */}
          <div className="rx-table">
            <div className="rx-thead" aria-hidden="true">
              <label className="rx-c-check">
                <input
                  type="checkbox"
                  checked={allVisibleSelected}
                  disabled={busy !== null || visibleIds.length === 0}
                  onChange={() => toggleSelectAll(visibleIds)}
                  aria-label={t("Select all matching")}
                  ref={selectAllRef}
                />
              </label>
              <span className="rx-c-relay">{t("Relay")}</span>
              <span className="rx-c-ip">{t("Egress IP")}</span>
              <span className="rx-c-lat">{t("Ping")}</span>
              <span className="rx-c-status">{t("Status")}</span>
              <span className="rx-c-actions" />
            </div>

            <div className={`rx-row is-direct ${directActive ? "is-primary" : ""} ${state.allowDirect ? "" : "is-off"}`}>
              <div className="rx-row-main">
                <span className="rx-c-check" />
                <div className="rx-c-relay">
                  <span className={`rx-dot ${state.allowDirect ? "is-ok" : "is-muted"}`} aria-hidden="true" />
                  <div className="rx-relay-text">
                    <span className="rx-relay-name">{t("Direct connection")}</span>
                    <div className="rx-relay-meta">
                      <span className="rx-chip is-provider is-direct">{t("System")}</span>
                      {directActive && <span className="rx-chip is-primary">★ {t("Primary")}</span>}
                    </div>
                  </div>
                </div>
                <div className="rx-c-ip">{t("Your own address")}</div>
                <div className="rx-c-lat">—</div>
                <div className="rx-c-status">
                  <StatusBadge tone={state.allowDirect ? "ok" : "muted"}>
                    {state.allowDirect ? t("Available") : t("Disabled")}
                  </StatusBadge>
                  {state.lastRouteInfo?.mode === "direct" && state.lastRouteInfo.status > 0 && (
                    <span className="rx-chip is-mono" dir="ltr">
                      {httpOf(state.lastRouteInfo.status)}
                    </span>
                  )}
                </div>
                <div className="rx-c-actions">
                  {!directActive && state.allowDirect && !state.rotate && (
                    <button
                      type="button"
                      className="btn btn-xs"
                      disabled={busy !== null}
                      onClick={() => void updateConfig({ activeId: "direct" })}
                      title={t("Make the direct connection the default first route")}
                    >
                      {t("Select as primary")}
                    </button>
                  )}
                </div>
              </div>
              <div className="rx-row-note">{t("System internet connection; no relay in between.")}</div>
            </div>

            {state.relays.length === 0 ? (
              <div className="rx-empty">
                <div className="rx-empty-icon" aria-hidden="true">🛰️</div>
                <div className="rx-empty-title">{t("No cloud relays registered yet")}</div>
                <p className="rx-empty-desc">
                  {t("To get around HTTP 429 errors, deploy a relay: it is created in your cloud account and enabled here.")}
                </p>
                <button type="button" className="btn btn-primary" onClick={() => setTab("deploy")}>
                  {t("Deploy a relay")}
                </button>
              </div>
            ) : visible.length === 0 ? (
              <div className="rx-empty">
                <div className="rx-empty-icon" aria-hidden="true">⌕</div>
                <div className="rx-empty-title">{t("No relay matches these filters.")}</div>
                <p className="rx-empty-desc">{t("Try another name or status, or clear the filters.")}</p>
                <button type="button" className="btn" onClick={clearFilters}>
                  {t("Clear filters")}
                </button>
              </div>
            ) : (
              visible.map((r) => {
                const health = healthOf(r)
                const isExpanded = expanded === r.id
                const isActive = state.activeId === r.id && !state.rotate
                return (
                  <div
                    key={r.id}
                    className={`rx-row ${isExpanded ? "is-expanded" : ""} ${isActive ? "is-primary" : ""} ${
                      selected.includes(r.id) ? "is-selected" : ""
                    }`}
                  >
                    <div
                      className="rx-row-main"
                      onClick={() => setExpanded(isExpanded ? null : r.id)}
                      title={t("Show details")}
                    >
                      <label className="rx-c-check" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          checked={selected.includes(r.id)}
                          disabled={busy !== null}
                          onChange={() => toggleSelected(r.id)}
                          aria-label={t("Select {name}", { name: r.name })}
                        />
                      </label>
                      <div className="rx-c-relay">
                        <span className={`rx-dot is-${health.tone}`} title={health.title} aria-hidden="true" />
                        <div className="rx-relay-text">
                          <span className="rx-relay-name">{r.name}</span>
                          <div className="rx-relay-meta">
                            {r.region && (
                              <span className="rx-chip is-mono" dir="ltr" title={t(regionLabel(r.region))}>
                                {r.region}
                              </span>
                            )}
                            <span className={`rx-chip is-provider is-${r.platform}`}>{platformLabel(r.platform, t)}</span>
                            {isActive && (
                              <span className="rx-chip is-primary">★ {t("Primary")}</span>
                            )}
                          </div>
                        </div>
                      </div>
                      <div className="rx-c-ip" dir="ltr">
                        {r.lastEgress || "—"}
                      </div>
                      <div className={`rx-c-lat is-${latencyTone(r.latency)}`} dir="ltr">
                        {typeof r.latency === "number" ? `${num(r.latency)} ms` : "—"}
                      </div>
                      <div className="rx-c-status">
                        <StatusBadge tone={health.tone} title={health.title}>
                          {health.label}
                        </StatusBadge>
                      </div>
                      <div className="rx-c-actions" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          className={`rx-icon-btn is-star ${isActive ? "is-on" : ""}`}
                          disabled={busy !== null || isActive || !r.enabled || state.rotate}
                          onClick={() => void updateConfig({ activeId: r.id })}
                          title={isActive ? t("Selected primary relay") : t("Make this the default first relay")}
                          aria-label={t("Make this the default first relay")}
                        >
                          ★
                        </button>
                        <button
                          type="button"
                          className="btn btn-xs"
                          disabled={busy !== null}
                          onClick={() => void handleTestRelay(r.id)}
                        >
                          {busy === `test:${r.id}` ? t("Testing…") : t("Test")}
                        </button>
                        <Switch
                          checked={r.enabled}
                          disabled={busy !== null}
                          onChange={(v) => void setRelayEnabled(r.id, v)}
                          label={r.enabled ? t("Disable") : t("Enable")}
                          title={r.enabled ? t("Disable") : t("Enable")}
                        />
                        <div className="rx-menu-wrap">
                          <button
                            type="button"
                            className="rx-icon-btn"
                            aria-haspopup="menu"
                            aria-expanded={menuOpen === r.id}
                            aria-label={t("More actions")}
                            title={t("More actions")}
                            disabled={busy !== null}
                            onClick={(e) => {
                              e.stopPropagation()
                              setMenuOpen(menuOpen === r.id ? null : r.id)
                            }}
                          >
                            ⋯
                          </button>
                          {menuOpen === r.id && (
                            <div className="rx-menu" role="menu">
                              {health.kind === "limited" && (
                                <button
                                  type="button"
                                  className="rx-menu-item"
                                  role="menuitem"
                                  onClick={() => {
                                    setMenuOpen(null)
                                    void clearRelayLimit(r.id)
                                  }}
                                >
                                  {t("Clear limit")}
                                </button>
                              )}
                              {canRotate(r) && (
                                <button
                                  type="button"
                                  className="rx-menu-item"
                                  role="menuitem"
                                  onClick={() => {
                                    setMenuOpen(null)
                                    void handleRecycleRelay(r.id)
                                  }}
                                >
                                  {t("Rotate container IP")}
                                </button>
                              )}
                              <button
                                type="button"
                                className="rx-menu-item"
                                role="menuitem"
                                onClick={() => {
                                  setMenuOpen(null)
                                  void copyText(r.url)
                                }}
                              >
                                {t("Copy URL")}
                              </button>
                              <button
                                type="button"
                                className="rx-menu-item is-danger"
                                role="menuitem"
                                onClick={() => {
                                  setMenuOpen(null)
                                  askDeleteRelay(r)
                                }}
                              >
                                {t("Delete")}
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                    {isExpanded && (
                      <div className="rx-row-detail">
                        <dl className="rx-detail-grid">
                          <div className="rx-detail-item is-wide">
                            <dt>{t("Relay URL")}</dt>
                            <dd className="rx-detail-inline">
                              <code className="rx-mono" dir="ltr">
                                {r.url}
                              </code>
                              <CopyButton text={r.url} />
                            </dd>
                          </div>
                          {r.lastError && (
                            <div className="rx-detail-item is-wide">
                              <dt>{t("Last error")}</dt>
                              <dd>
                                <pre className="rx-error-box" dir="auto">
                                  {r.lastError}
                                </pre>
                              </dd>
                            </div>
                          )}
                          <div className="rx-detail-item">
                            <dt>{t("Region")}</dt>
                            <dd>{r.region ? `${r.region} · ${t(regionLabel(r.region))}` : t("Global (Edge)")}</dd>
                          </div>
                          <div className="rx-detail-item">
                            <dt>{t("Runtime")}</dt>
                            <dd className="rx-mono" dir="ltr">
                              {r.runtime || "—"}
                            </dd>
                          </div>
                          <div className="rx-detail-item">
                            <dt>{t("Container")}</dt>
                            <dd className="rx-mono" dir="ltr">
                              {r.lastInstance || "—"}
                            </dd>
                          </div>
                          <div className="rx-detail-item">
                            <dt>{t("429 responses")}</dt>
                            <dd>
                              {t("{total} in total · {week} in 7 days · {month} in 30 days", {
                                total: num(r.stats?.limited || 0),
                                week: num(r.stats7d?.limited || 0),
                                month: num(r.stats30d?.limited || 0),
                              })}
                            </dd>
                          </div>
                          <div className="rx-detail-item">
                            <dt>{t("Swapped IPs")}</dt>
                            <dd className="rx-mono" dir="ltr">
                              {num(r.spentCount)}
                              {r.spentIps?.length ? ` · ${r.spentIps.join(", ")}` : ""}
                            </dd>
                          </div>
                          {health.until > Date.now() && (
                            <div className="rx-detail-item">
                              <dt>{t("Limited for")}</dt>
                              <dd>{formatRemaining(health.until)}</dd>
                            </div>
                          )}
                        </dl>
                      </div>
                    )}
                  </div>
                )
              })
            )}
          </div>

          {/* How the pool has done, and what it did lately */}
          <div className="rx-bottom-grid">
            <section className="relays-card">
              <div className="relays-card-head">
                <div>
                  <div className="relays-section-title">{t("How your relays have done")}</div>
                  <p className="relays-section-desc">
                    {t("Requests that succeeded, were refused, redirected to the next relay, or hit the rate limit:")}
                  </p>
                </div>
                <div className="relays-window-tabs" role="tablist">
                  <button
                    type="button"
                    className={`relays-window-tab ${statsWindow === 7 ? "is-active" : ""}`}
                    onClick={() => setStatsWindow(7)}
                  >
                    {t("Last 7 days")}
                  </button>
                  <button
                    type="button"
                    className={`relays-window-tab ${statsWindow === 30 ? "is-active" : ""}`}
                    onClick={() => setStatsWindow(30)}
                  >
                    {t("Last 30 days")}
                  </button>
                </div>
              </div>

              <div className="relays-table-wrap">
                <table className="relays-stats-table">
                  <thead>
                    <tr>
                      <th>{t("Relay")}</th>
                      <th>{t("Region")}</th>
                      <th>{t("Worked")}</th>
                      <th>{t("Refused")}</th>
                      <th>{t("Redirected")}</th>
                      <th>{t("Failed")}</th>
                      <th>{t("Retry limit")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {routeRowCount === 0 ? (
                      <tr>
                        <td colSpan={7} className="relays-table-empty">
                          {t("No statistics to show yet.")}
                        </td>
                      </tr>
                    ) : (
                      <>
                        {state.relays.map((r) => {
                          const row = statsWindow === 7 ? r.stats7d || r.stats : r.stats30d || r.stats
                          return (
                            <tr key={r.id}>
                              <td>
                                <div className="relays-table-name-cell">
                                  <span className={`rx-chip is-provider is-${r.platform}`}>{platformLabel(r.platform, t)}</span>
                                  <strong dir="ltr">{r.name}</strong>
                                </div>
                              </td>
                              <td>{r.region ? `${r.region} (${t(regionLabel(r.region))})` : t("Global (Edge)")}</td>
                              <td className="stat-col-ok">{num(row?.ok || 0)}</td>
                              <td className={row?.refused ? "stat-col-warn" : ""}>{num(row?.refused || 0)}</td>
                              <td className={row?.redirected ? "stat-col-info" : ""}>{num(row?.redirected || 0)}</td>
                              <td className={row?.failed ? "stat-col-err" : ""}>{num(row?.failed || 0)}</td>
                              <td className={row?.limited ? "stat-col-warn" : ""}>{num(row?.limited || 0)}</td>
                            </tr>
                          )
                        })}
                        {routeRowCount > 1 && (
                          <tr className="relays-table-total-row">
                            <td>{t("All relays")}</td>
                            <td>—</td>
                            <td className="stat-col-ok">{num(totals.ok)}</td>
                            <td>{num(totals.refused)}</td>
                            <td>{num(totals.redirected)}</td>
                            <td>{num(totals.failed)}</td>
                            <td>{num(totals.limited)}</td>
                          </tr>
                        )}
                      </>
                    )}
                  </tbody>
                </table>
              </div>
            </section>

            {state.events && state.events.length > 0 && (
              <section className="relays-card">
                <div className="relays-section-title">{t("Recent relay rotation events")}</div>
                <div className="relay-events-list">
                  {state.events.slice(0, 8).map((ev) => (
                    <div key={ev.id} className={`relay-event-item is-${ev.level}`}>
                      <span className="relay-event-time">
                        {new Date(ev.time).toLocaleTimeString("fa-IR", {
                          hour: "2-digit",
                          minute: "2-digit",
                          second: "2-digit",
                        })}
                      </span>
                      <span className="relay-event-msg">{ev.message}</span>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        </section>
      )}

      {tab === "routing" && (
        <section className="rx-panel" role="tabpanel">
          <div className="rx-settings">
            <div className="rx-card">
              <div className="rx-card-head">
                <div className="rx-card-title">{t("Primary & active route")}</div>
                <p className="rx-card-desc">
                  {t("Choose one primary route or let the app rotate and fail over across the direct connection and cloud relays.")}
                </p>
              </div>
              <div className="rx-route-current">
                <span>{t("Last request went through:")}</span>
                <strong>
                  {lastRoute?.mode === "direct"
                    ? t("Direct connection")
                    : lastRoute?.mode === "relay"
                      ? lastRoute.relayName || lastRoute.platform || t("Relay")
                      : lastRoute?.mode === "blocked"
                        ? t("Blocked")
                        : t("No request routed yet")}
                </strong>
                {lastRoute?.blockedReason ? (
                  <span className="rx-route-detail">{lastRoute.blockedReason}</span>
                ) : lastRoute?.status ? (
                  <span className="rx-route-detail" dir="ltr">
                    {httpOf(lastRoute.status)}
                  </span>
                ) : null}
              </div>
              <label className="rx-field">
                <span>{t("Primary route")}</span>
                <select
                  className="settings-input"
                  value={state.activeId}
                  disabled={busy === "config"}
                  onChange={(e) => void updateConfig({ activeId: e.target.value })}
                >
                  <option value="">{t("Automatic — rotate and fail over across all routes")}</option>
                  <optgroup label={t("Direct connection")}>
                    <option value="direct">{t("Direct connection")}</option>
                  </optgroup>
                  {state.relays.some((r) => r.enabled !== false) && (
                    <optgroup label={t("Cloud relays")}>
                      {state.relays
                        .filter((r) => r.enabled !== false)
                        .map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name} — {healthOf(r).label}
                          </option>
                        ))}
                    </optgroup>
                  )}
                </select>
              </label>
              <div className="rx-hint">
                {t("This route is tried first. Automatic distributes requests and fails over across every enabled route.")}
              </div>
            </div>

            <div className="rx-card">
              <div className="rx-card-head">
                <div className="rx-card-title">{t("Rotation & failover")}</div>
                <p className="rx-card-desc">{t("Decide how requests move between the direct connection and the cloud relays.")}</p>
              </div>
              <div className="rx-toggles">
                <Toggle
                  checked={state.rotate}
                  disabled={busy === "config"}
                  onChange={(v) => void updateConfig({ rotate: v })}
                  label={t("Automatic rotation across all routes")}
                  description={t("Each new request goes to the next route: cloud relays and the direct connection.")}
                />
                <Toggle
                  checked={state.exhaustedFailover}
                  disabled={busy === "config"}
                  onChange={(v) => void updateConfig({ exhaustedFailover: v })}
                  label={t("Automatic failover to the next route on 429 or errors")}
                  description={t("If a relay or the direct connection fails or is rate-limited, move to the next healthy route without showing an error.")}
                />
                <Toggle
                  checked={state.allowDirect}
                  disabled={busy === "config"}
                  onChange={(v) => void updateConfig({ allowDirect: v })}
                  label={t("Allow direct connection")}
                  description={t("Direct can be selected as the primary route; this switch controls whether it also joins automatic rotation and failover.")}
                />
              </div>
              <label className="rx-field is-inline" htmlFor="relay-rotations-select">
                <span>{t("Maximum container recycle attempts per request:")}</span>
                <select
                  id="relay-rotations-select"
                  className="settings-input"
                  value={state.relayRotations}
                  disabled={busy === "config"}
                  onChange={(e) => void updateConfig({ relayRotations: Number(e.target.value) })}
                >
                  {[1, 2, 3, 4, 6, 8].map((n) => (
                    <option key={n} value={n}>
                      {t("{n} container rotations", { n: num(n) })}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="rx-card">
              <div className="rx-card-head">
                <div className="rx-card-title">{t("Services covered by the relay")}</div>
                <p className="rx-card-desc">
                  {t("Choose which services' traffic in opencode.json should pass through the local relay gateway:")}
                </p>
              </div>
              <div className="rx-toggles">
                {KNOWN_PROVIDERS.map((p) => (
                  <Toggle
                    key={p.id}
                    checked={(state.providers || []).includes(p.id)}
                    disabled={busy === "config"}
                    onChange={() => toggleProvider(p.id)}
                    label={p.label}
                    description={t(p.desc)}
                  />
                ))}
              </div>
            </div>

            <div className="rx-card is-danger">
              <div className="rx-card-head">
                <div className="rx-card-title">{t("Danger zone")}</div>
                <p className="rx-card-desc">
                  {t("Removing every relay deletes each deployed project, site or service on its platform and switches relay routing off. Requests then go through the direct connection only.")}
                </p>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-danger"
                disabled={busy !== null || state.relays.length === 0}
                onClick={askDeleteAll}
              >
                {t("Delete all relays")}
              </button>
            </div>
          </div>
        </section>
      )}

      {tab === "deploy" && (
        <section className="rx-panel" role="tabpanel">
          <div className="rx-card-head rx-deploy-head">
            <div className="rx-card-title">{t("Deploy a new cloud relay automatically")}</div>
            <p className="rx-card-desc">
              {t("Pick a platform and the relay script will be created, configured and enabled in your cloud account with your API token:")}
            </p>
          </div>
          <div className="rx-deploy-grid">
            {DEPLOY_CARDS.map((card) => {
              const deployed = state.relays.filter((r) => r.platform === card.platform).length
              return (
                <div key={card.platform} className={`rx-deploy-card is-${card.tone} is-${card.platform}`}>
                  <div className="rx-deploy-top">
                    <span className="rx-deploy-icon" aria-hidden="true">
                      {card.platform === "vercel" ? "▲" : card.platform === "netlify" ? "◆" : "⬢"}
                    </span>
                    <div className="rx-deploy-name-block">
                      <div className="rx-deploy-name">{DEPLOY_HELP[card.platform].label}</div>
                      <div className="rx-deploy-meta">
                        <span className={`rx-tag is-${card.tone}`}>{t(card.tag)}</span>
                        {deployed > 0 && <span className="rx-tag">{t("{n} deployed", { n: num(deployed) })}</span>}
                      </div>
                    </div>
                  </div>
                  <ul className="rx-deploy-points">
                    {card.points.map((point) => (
                      <li key={point}>{t(point)}</li>
                    ))}
                  </ul>
                  <button
                    type="button"
                    className={`btn btn-sm ${card.tone === "good" ? "btn-primary" : ""}`}
                    onClick={() => setDeployModalPlatform(card.platform)}
                  >
                    {t("Deploy on {platform}", { platform: DEPLOY_HELP[card.platform].label })}
                  </button>
                </div>
              )
            })}
          </div>
        </section>
      )}

      <ConfirmDialog request={confirm} busy={busy !== null} onCancel={closeConfirm} />

      {/* Rich Platform Deploy Dialog (opencode-chat style) */}
      {deployModalPlatform && (
        <DeployRelayModal
          platform={deployModalPlatform}
          state={state}
          deployedVercelRegions={deployedVercelRegions}
          deployedRailwayRegions={deployedRailwayRegions}
          onClose={() => setDeployModalPlatform(null)}
          onStateUpdated={(nextState, msg) => {
            setState(nextState)
            if (msg) setNotice(msg)
            onChanged?.()
          }}
        />
      )}
    </div>
  )
}

function DeployRelayModal({  platform,
  state,
  deployedVercelRegions,
  deployedRailwayRegions,
  onClose,
  onStateUpdated,
}: {
  platform: DeployPlatform
  state: RelayState
  deployedVercelRegions: Set<string>
  deployedRailwayRegions: Set<string>
  onClose: () => void
  onStateUpdated: (next: RelayState, notice?: string) => void
}) {
  const { t, num } = useI18n()
  const help = DEPLOY_HELP[platform]
  const hasSavedToken = Boolean(state.savedTokens?.[platform])

  const [token, setToken] = useState("")
  const [remember, setRemember] = useState(true)
  const [name, setName] = useState("")
  const [runtime, setRuntime] = useState<"bun" | "node">("bun")
  const isContainer = CONTAINER_PLATFORMS.has(platform)
  const [railwayRegions, setRailwayRegions] = useState<string[]>(["iad"])

  const defaultRegion = useMemo(() => {
    const unused = VERCEL_REGIONS.find((r) => !deployedVercelRegions.has(r.id))
    return unused ? unused.id : "fra1"
  }, [deployedVercelRegions])

  const [selectedRegions, setSelectedRegions] = useState<string[]>([defaultRegion])
  // Every Vercel project can be deployed to several regions in one run: each
  // selected location becomes its own project and the panel deploys them one
  // after another.
  const multiRegion = platform === "vercel" || platform === "railway"
  const chosenRegions = platform === "vercel" ? selectedRegions : railwayRegions
  const [planInfo, setPlanInfo] = useState<PlanInspect | null>(null)
  const [checkingPlan, setCheckingPlan] = useState(false)
  const [deploying, setDeploying] = useState(false)
  const [batchJobs, setBatchJobs] = useState<BatchJob[] | null>(null)
  const [modalError, setModalError] = useState<string | null>(null)
  const stopBatchRef = useRef(false)

  const canAuthenticate = token.trim().length >= 8 || hasSavedToken
  const regionsReady = platform === "vercel" ? selectedRegions.length > 0 : true
  const toggleRegion = (id: string) => {
    setSelectedRegions((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  const toggleRailwayRegion = (id: string) => {
    setRailwayRegions((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  const handleForgetToken = async () => {
    setModalError(null)
    try {
      const res = await appPost<{ ok: boolean; state: RelayState }>("/app/relays/token/forget", { platform })
      onStateUpdated(res.state)
    } catch (e: any) {
      setModalError(e.message || String(e))
    }
  }

  const handleCheckVercelPlan = async () => {
    setCheckingPlan(true)
    setModalError(null)
    try {
      const res = await appPost<PlanInspect & { state: RelayState }>("/app/relays/inspect", {
        token: token.trim() || undefined,
        useSaved: !token.trim() && hasSavedToken,
        remember,
      })
      setPlanInfo(res)
      if (res.state) onStateUpdated(res.state)
    } catch (e: any) {
      setModalError(e.message || String(e))
    } finally {
      setCheckingPlan(false)
    }
  }

  const handleStartDeploy = async () => {
    if (!canAuthenticate) {
      setModalError(t("Please enter the {platform} API token.", { platform: help.label }))
      return
    }
    setDeploying(true)
    setModalError(null)
    stopBatchRef.current = false

    // One location takes the simple path; only a real multi-location choice
    // runs the batch.
    if (!multiRegion || chosenRegions.length <= 1) {
      const region =
        platform === "vercel"
          ? selectedRegions[0]
          : platform === "railway"
            ? railwayRegions[0]
            : undefined
      try {
        const res = await appPost<{ ok: boolean; relay: RelayEntry; state: RelayState }>("/app/relays/deploy", {
          platform,
          token: token.trim() || undefined,
          useSaved: !token.trim() && hasSavedToken,
          remember,
          name: name.trim() || undefined,
          region,
          runtime: platform === "vercel" ? runtime : undefined,
        })
        onStateUpdated(
          res.state,
          `${t("Relay \"{name}\" was created and enabled on {platform}", { name: res.relay.name, platform: help.label })}${res.relay.lastEgress ? ` ${t("(IP: {ip})", { ip: res.relay.lastEgress })}` : ""}.`,
        )
        onClose()
      } catch (e: any) {
        setModalError(e.message || String(e))
      } finally {
        setDeploying(false)
      }
      return
    }

    const baseSlug = name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 28)

    const initialJobs: BatchJob[] = chosenRegions.map((reg) => ({
      region: reg,
      // The server adds the region suffix and a random tail; sending the region
      // again here produced names like "opencode-relay-iad-iad" and collided on
      // the second deploy.
      name: baseSlug || "opencode-relay",
      status: "waiting",
    }))
    setBatchJobs(initialJobs)

    let latestState = state
    let successCount = 0

    for (let i = 0; i < initialJobs.length; i++) {
      if (stopBatchRef.current) {
        setBatchJobs((prev) =>
          (prev || []).map((j, idx) => (idx >= i ? { ...j, status: "skipped", detail: t("Stopped by user") } : j)),
        )
        break
      }

      const job = initialJobs[i]
      setBatchJobs((prev) => (prev || []).map((j, idx) => (idx === i ? { ...j, status: "running" } : j)))

      try {
        const res = await appPost<{ ok: boolean; relay: RelayEntry; state: RelayState }>("/app/relays/deploy", {
          platform,
          token: token.trim() || undefined,
          useSaved: !token.trim() && (hasSavedToken || i > 0),
          remember,
          name: job.name,
          region: job.region,
          batch: true,
          runtime: platform === "vercel" ? runtime : undefined,
        })
        latestState = res.state
        successCount++
        onStateUpdated(latestState)
        setBatchJobs((prev) =>
          (prev || []).map((j, idx) =>
            idx === i
              ? {
                  ...j,
                  name: res.relay.name,
                  status: "done",
                  detail: res.relay.lastEgress ? `IP: ${res.relay.lastEgress}` : res.relay.url,
                }
              : j,
          ),
        )
      } catch (e: any) {
        setBatchJobs((prev) =>
          (prev || []).map((j, idx) =>
            idx === i ? { ...j, status: "failed", detail: e.message || String(e) } : j,
          ),
        )
      }
    }

    setDeploying(false)
    if (successCount > 0) {
      onStateUpdated(
        latestState,
        t("{n} relays were deployed to the selected regions.", { n: num(successCount) }),
      )
    }
  }

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !deploying) onClose()
      }}
    >
      <div className="modal relays-deploy-modal" role="dialog" aria-modal="true">
        <header className="modal-header">
          <h2>{t("Deploy a relay on {platform}", { platform: help.label })}</h2>
          <button type="button" className="icon-btn" disabled={deploying} onClick={onClose}>
            ✕
          </button>
        </header>

        <div className="modal-body relays-modal-body">
          {/* Explanation Box ("What is a ... relay?" + "How to get the token") */}
          <div className="deploy-help-box">
            <div className="deploy-help-title">{t("What is a {platform} relay and how does it work?", { platform: help.label })}</div>
            <ul className="deploy-help-list">
              {help.what.map((item, idx) => (
                <li key={idx}>{t(item)}</li>
              ))}
            </ul>
            <div className="deploy-help-title">{t("How to get an access token:")}</div>
            <ol className="deploy-help-steps">
              {help.steps.map((step, idx) => (
                <li key={idx}>{t(step)}</li>
              ))}
            </ol>
            <div className={`deploy-compat-callout is-${help.note.tone}`}>{t(help.note.text)}</div>
          </div>

          {modalError && <div className="relay-alert relay-alert-error">⚠️ {modalError}</div>}

          {/* API Token Section */}
          <div className="settings-field">
            <div className="deploy-label-row">
              <label>{t("{platform} account API token", { platform: help.label })}</label>
              <a
                href={help.tokenUrl}
                target="_blank"
                rel="noreferrer"
                className="deploy-external-link"
              >
                {t("Create a token on {platform} ↗", { platform: help.label })}
              </a>
            </div>
            <input
              type="password"
              className="settings-input"
              dir="ltr"
              placeholder={hasSavedToken ? t("A token is already saved on this machine — enter a new token to replace it") : help.placeholder}
              value={token}
              disabled={deploying}
              onChange={(e) => setToken(e.target.value)}
            />

            <div className="deploy-token-toolbar">
              <label className="deploy-remember-check">
                <input
                  type="checkbox"
                  checked={remember}
                  disabled={deploying}
                  onChange={(e) => setRemember(e.target.checked)}
                />
                <span>{t("Save this token on this computer for future deployments")}</span>
              </label>

              <div className="deploy-token-actions">
                {hasSavedToken && (
                  <button
                    type="button"
                    className="btn btn-xs"
                    disabled={deploying}
                    onClick={() => void handleForgetToken()}
                  >
                    {t("Delete saved token")}
                  </button>
                )}
                {platform === "vercel" && (
                  <button
                    type="button"
                    className="btn btn-xs"
                    disabled={!canAuthenticate || checkingPlan || deploying}
                    onClick={() => void handleCheckVercelPlan()}
                  >
                    {checkingPlan ? t("Checking…") : t("Check my plan")}
                  </button>
                )}
              </div>
            </div>

            {planInfo && (
              <div className="deploy-plan-banner">
                {t("Detected plan: {plan}", { plan: planInfo.plan.toUpperCase() })}
                {planInfo.team ? ` ${t("(team: {team})", { team: planInfo.team })}` : ` ${t("(personal account)")}`} • {t("Current projects: {n}", {
                  n: `${num(planInfo.projects)}${planInfo.projectsMore ? "+" : ""}`,
                })}
                {planInfo.limits.projects ? ` ${t("of {n}", { n: num(planInfo.limits.projects) })}` : ""} • {t("Daily deploy limit: {n}", {
                  n: num(planInfo.limits.deploymentsPerDay),
                })}
              </div>
            )}
          </div>

          {/* Railway regions: same multi-select as Vercel, one service each */}
          {platform === "railway" && (
            <div className="settings-field">
              <div className="deploy-regions-header">
                <div>
                  <label>{t("Server regions — multiple selection is supported")}</label>
                  <div className="relays-check-desc">
                    {t("Each selected region becomes its own relay service in the shared Railway project, so one press of Deploy creates them all. Regions that already have a relay are marked.")}
                  </div>
                </div>
                <div className="deploy-regions-actions">
                  <span className="deploy-regions-count">
                    {t("{n} regions selected", { n: num(railwayRegions.length) })}
                  </span>
                  <button
                    type="button"
                    className="btn btn-xs"
                    disabled={deploying}
                    onClick={() => setRailwayRegions(RAILWAY_REGIONS.map((r) => r.id))}
                  >
                    {t("Select all ({n})", { n: num(RAILWAY_REGIONS.length) })}
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs"
                    disabled={deploying}
                    onClick={() => setRailwayRegions([])}
                  >
                    {t("Clear")}
                  </button>
                </div>
              </div>

              <div className="deploy-regions-grid">
                {RAILWAY_REGIONS.map((reg) => {
                  const checked = railwayRegions.includes(reg.id)
                  const alreadyHas = deployedRailwayRegions.has(reg.id)
                  return (
                    <label
                      key={reg.id}
                      className={`deploy-region-item ${checked ? "is-selected" : ""} ${alreadyHas ? "has-existing" : ""}`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={deploying}
                        onChange={() => toggleRailwayRegion(reg.id)}
                      />
                      <div className="deploy-region-text">
                        <span className="deploy-region-label">{t(reg.label)}</span>
                        <span className="deploy-region-code" dir="ltr">
                          {reg.id}
                        </span>
                      </div>
                    </label>
                  )
                })}
              </div>
            </div>
          )}

          {/* Vercel 19-Region Multi-Select Grid */}
          {platform === "vercel" && (
            <div className="settings-field">
              <div className="deploy-regions-header">
                <div>
                  <label>{t("Server regions — multiple selection is supported")}</label>
                  <div className="relays-check-desc">
                    {t("Each region creates an independent project with its own IP pool. Regions that already have a relay are marked.")}
                  </div>
                </div>
                <div className="deploy-regions-actions">
                  <span className="deploy-regions-count">
                    {t("{n} regions selected", { n: num(selectedRegions.length) })}
                  </span>
                  <button
                    type="button"
                    className="btn btn-xs"
                    disabled={deploying}
                    onClick={() => setSelectedRegions(VERCEL_REGIONS.map((r) => r.id))}
                  >
                    {t("Select all ({n})", { n: num(VERCEL_REGIONS.length) })}
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs"
                    disabled={deploying}
                    onClick={() =>
                      setSelectedRegions(
                        VERCEL_REGIONS.filter((r) => !deployedVercelRegions.has(r.id)).map((r) => r.id),
                      )
                    }
                  >
                    {t("Regions without a relay")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs"
                    disabled={deploying}
                    onClick={() => setSelectedRegions([])}
                  >
                    {t("Clear")}
                  </button>
                </div>
              </div>

              <div className="deploy-regions-grid">
                {VERCEL_REGIONS.map((reg) => {
                  const checked = selectedRegions.includes(reg.id)
                  const alreadyHas = deployedVercelRegions.has(reg.id)
                  return (
                    <label
                      key={reg.id}
                      className={`deploy-region-item ${checked ? "is-selected" : ""} ${alreadyHas ? "has-existing" : ""}`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={deploying}
                        onChange={() => toggleRegion(reg.id)}
                      />
                      <div className="deploy-region-text">
                        <div className="deploy-region-top">
                          <code className="deploy-region-code">{reg.id}</code>
                          {alreadyHas && <span className="deploy-region-existing-tag">{t("Has relay")}</span>}
                        </div>
                        <span className="deploy-region-label">{t(reg.label)}</span>
                      </div>
                    </label>
                  )
                })}
              </div>
            </div>
          )}

          {/* Runtime & Project Name Row */}
          <div className="relays-form-grid">
            {platform === "vercel" && (
              <div className="settings-field">
                <label>{t("Function runtime")}</label>
                <select
                  className="settings-input"
                  value={runtime}
                  disabled={deploying}
                  onChange={(e) => setRuntime(e.target.value as "bun" | "node")}
                >
                  <option value="bun">{t("Bun 1.x (recommended — full container rotation and TLS support)")}</option>
                  <option value="node">{t("Node.js (manual Bun TLS fingerprint)")}</option>
                </select>
              </div>
            )}

            <div className="settings-field">
              <label>{t(help.nameLabel)}</label>
              <input
                type="text"
                className="settings-input"
                dir="ltr"
                placeholder={
                  platform === "vercel" && selectedRegions.length > 1
                    ? t("Name prefix (each region code is appended automatically)")
                    : `opencode-relay${platform === "vercel" && selectedRegions[0] ? `-${selectedRegions[0]}` : ""}`
                }
                value={name}
                disabled={deploying}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
          </div>

          {/* Batch Progress Queue when deploying multiple regions */}
          {batchJobs && (
            <div className="deploy-batch-box">
              <div className="deploy-batch-header">
                <strong>{t("Batch deployment status ({done} of {total})", {
                  done: num(batchJobs.filter((j) => j.status === "done").length),
                  total: num(batchJobs.length),
                })}</strong>
                {deploying && (
                  <button
                    type="button"
                    className="btn btn-xs btn-danger"
                    onClick={() => {
                      stopBatchRef.current = true
                    }}
                  >
                    {t("Stop after this item")}
                  </button>
                )}
              </div>
              <div className="deploy-batch-list">
                {batchJobs.map((job) => (
                  <div key={job.region} className={`deploy-batch-row is-${job.status}`}>
                    <code className="deploy-region-code">{job.region}</code>
                    <span className="deploy-batch-name" dir="ltr">
                      {job.name}
                    </span>
                    <span className="deploy-batch-status">
                      {job.status === "waiting" && t("Waiting…")}
                      {job.status === "running" && t("Building and testing on {platform}…", { platform: help.label })}
                      {job.status === "done" && t("✓ Enabled ({detail})", { detail: job.detail || "" })}
                      {job.status === "failed" && t("✕ Error: {detail}", { detail: job.detail || "" })}
                      {job.status === "skipped" && t("Skipped")}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        <footer className="modal-footer">
          <button type="button" className="btn" disabled={deploying} onClick={onClose}>
            {batchJobs && !deploying ? t("Close") : t("Cancel")}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={deploying || !canAuthenticate || !regionsReady}
            onClick={() => void handleStartDeploy()}
          >
            {deploying
              ? t("Building and starting (about 20–45 seconds)…")
              : multiRegion && chosenRegions.length > 1
                ? t("Deploy {n} relays to {platform} automatically", {
                    n: num(chosenRegions.length),
                    platform: help.label,
                  })
                : t("Deploy the relay to {platform} automatically", { platform: help.label })}
          </button>
        </footer>
      </div>
    </div>
  )
}
