import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { fileURLToPath } from "node:url"
import zlib from "node:zlib"
import { modify, applyEdits, parse as parseJsonc } from "jsonc-parser"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function langOf(input) {
  const value = typeof input === "string" ? input : input?.lang
  return value === "fa" ? "fa" : "en"
}

function tr(input, en, fa) {
  return langOf(input) === "fa" ? fa : en
}

const VERCEL_SOURCE = fs.readFileSync(path.join(__dirname, "relays", "vercel-bun", "api", "relay.js"), "utf8")
const NETLIFY_SOURCE = fs.readFileSync(path.join(__dirname, "relays", "netlify-relay.js"), "utf8")
const SERVICE_SOURCE = fs.readFileSync(path.join(__dirname, "relays", "node-service-relay.js"), "utf8")
const SERVICE_PACKAGE = fs.readFileSync(path.join(__dirname, "relays", "package.json"), "utf8")
const SERVICE_DOCKERFILE = fs.readFileSync(path.join(__dirname, "relays", "Dockerfile"), "utf8")

export const PLATFORMS = ["vercel", "netlify", "railway"]

export const SERVICE_PLATFORMS = new Set(["railway"])

export const DEFAULT_PROVIDER_URLS = {
  opencode: "https://opencode.ai/inference/openai/v1",
}

function relayStorePath() {
  if (process.env.OPENCODE_CHAT_RELAY_STORE) {
    const override = path.resolve(process.env.OPENCODE_CHAT_RELAY_STORE)
    fs.mkdirSync(path.dirname(override), { recursive: true })
    return override
  }
  const base =
    process.platform === "win32"
      ? path.join(os.homedir(), ".config", "opencode")
      : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode")
  fs.mkdirSync(base, { recursive: true })
  return path.join(base, "relays.json")
}

// Relay platforms that no longer exist in the panel. Their entries are
// dropped when the store is loaded, the same way the Cloudflare ones are.
const REMOVED_PLATFORMS = new Set(["vercel-rewrite", "vercel-rewrite-test"])

const SETTINGS_REVISION = 2
const DEFAULT_SETTINGS = {
  settingsRevision: SETTINGS_REVISION,
  enabled: false,
  activeId: "",
  rotate: false,
  exhaustedFailover: true,
  allowDirect: true,
  relayRotations: 4,
  providers: ["opencode"],
  originalUrls: {
    opencode: "https://opencode.ai/inference/openai/v1",
  },
  savedTokens: {
    vercel: "",
    netlify: "",
    railway: "",
  },
  savedAccount: "",
  relays: [],
}

let state = loadState()

let staleCodeHint = false
export function setStaleCodeHint(value) {
  staleCodeHint = Boolean(value)
}

if (Number(state.settingsRevision ?? 0) < SETTINGS_REVISION) {
  state.enabled = false
  state.settingsRevision = SETTINGS_REVISION
  saveState()
}

function loadState() {
  try {
    const raw = fs.readFileSync(relayStorePath(), "utf8")
    const parsed = JSON.parse(raw)
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      providers: Array.isArray(parsed.providers) ? parsed.providers : ["opencode"],
      originalUrls: { ...DEFAULT_SETTINGS.originalUrls, ...(parsed.originalUrls || {}) },
      savedTokens: { ...DEFAULT_SETTINGS.savedTokens, ...(parsed.savedTokens || {}) },
      savedAccount: typeof parsed.savedAccount === "string" ? parsed.savedAccount : "",
      // The Cloudflare and Vercel-rewrite platforms were removed, so entries
      // from those builds are dropped from the list on load instead of showing
      // up as broken routes that can no longer be tested or deleted.
      relays: Array.isArray(parsed.relays)
        ? parsed.relays.filter((r) => r && r.platform !== "cloudflare" && !REMOVED_PLATFORMS.has(r.platform))
        : [],
      settingsRevision: Number.isFinite(Number(parsed.settingsRevision))
        ? Number(parsed.settingsRevision)
        : 0,
    }
  } catch {
    return structuredClone(DEFAULT_SETTINGS)
  }
}

export function saveState() {
  const file = relayStorePath()
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8")
  fs.renameSync(tmp, file)
}

const spentEgress = new Map() // relayId -> Map<ip, untilTimestamp>
const liveEgress = new Map() // relayId -> current egress IP
const liveInstance = new Map() // relayId -> current container instance ID
const bunRelays = new Set() // relayIds confirmed to support multi-instance recycling
const rotating = new Map() // relayId -> Promise<boolean>
const recentEvents = [] // diagnostic log entries for the UI
let lastRouteInfo = {
  mode: "", // "relay" | "direct" | "blocked"
  relayId: "",
  relayName: "",
  platform: "",
  region: "",
  egress: "",
  status: 0,
  blocked: false,
  blockedReason: "",
  time: 0,
}

function recordRouteOutcome(info) {
  lastRouteInfo = {
    ...lastRouteInfo,
    ...info,
    time: Date.now(),
  }
}

function logRelayEvent(level, message, detail = {}) {
  recentEvents.unshift({
    id: crypto.randomUUID(),
    time: Date.now(),
    level,
    message,
    ...detail,
  })
  if (recentEvents.length > 80) recentEvents.length = 80
}

const now = () => Date.now()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function dayKey(ts = now()) {
  return new Date(ts).toISOString().slice(0, 10)
}

function recordStat(relay, kind) {
  if (!relay) return
  relay.stats = relay.stats || { ok: 0, refused: 0, limited: 0, redirected: 0, failed: 0, daily: {} }
  relay.stats[kind] = (relay.stats[kind] || 0) + 1
  if (!relay.stats.daily || typeof relay.stats.daily !== "object") relay.stats.daily = {}
  const dk = dayKey()
  const bucket = relay.stats.daily[dk] || { ok: 0, refused: 0, limited: 0, redirected: 0, failed: 0 }
  bucket[kind] = (bucket[kind] || 0) + 1
  relay.stats.daily[dk] = bucket
  const keys = Object.keys(relay.stats.daily).sort()
  while (keys.length > 35) {
    const old = keys.shift()
    if (old) delete relay.stats.daily[old]
  }
}

function aggregateWindowStats(relay, days) {
  const s = relay?.stats || {}
  const daily = s.daily && typeof s.daily === "object" ? s.daily : null
  if (!daily || Object.keys(daily).length === 0) {
    return {
      ok: Number(s.ok || 0),
      refused: Number(s.refused || 0),
      limited: Number(s.limited || 0),
      redirected: Number(s.redirected || 0),
      failed: Number(s.failed || 0),
    }
  }
  const cutoff = new Date(now() - (days - 1) * 86400000).toISOString().slice(0, 10)
  const out = { ok: 0, refused: 0, limited: 0, redirected: 0, failed: 0 }
  for (const [d, row] of Object.entries(daily)) {
    if (d >= cutoff && row && typeof row === "object") {
      out.ok += Number(row.ok || 0)
      out.refused += Number(row.refused || 0)
      out.limited += Number(row.limited || 0)
      out.redirected += Number(row.redirected || 0)
      out.failed += Number(row.failed || 0)
    }
  }
  return out
}

export function nextResetAt() {
  const d = new Date()
  d.setUTCHours(24, 0, 0, 0)
  return d.getTime()
}

export function parseRetryAfter(value) {
  if (!value) return 0
  const n = Number(value)
  if (Number.isFinite(n)) return Math.max(0, n)
  const at = Date.parse(value)
  return Number.isFinite(at) ? Math.max(0, Math.round((at - now()) / 1000)) : 0
}

const FREE_LIMIT_TEXT = /FreeUsageLimit|Free usage limit|rate.?limit|quota|too many requests|429/i

export function detectExhaustionFromBody(status, retryAfterHeader, text) {
  if (status !== 429) return null
  const seconds = parseRetryAfter(retryAfterHeader)
  if (seconds > 0) {
    const capped = Math.min(seconds, 86400)
    return { until: now() + capped * 1000, seconds: capped, refused: false }
  }
  if (FREE_LIMIT_TEXT.test(text)) {
    return { until: now() + 15 * 60 * 1000, seconds: 900, refused: true }
  }
  return { until: now() + 5 * 60 * 1000, seconds: 300, refused: false }
}

function spentList(id) {
  const m = spentEgress.get(id)
  if (!m) return []
  const t = now()
  for (const [ip, until] of m) {
    if (until <= t) m.delete(ip)
  }
  return [...m.keys()]
}

function markSpent(id, ip, until) {
  if (!ip) return
  let m = spentEgress.get(id)
  if (!m) {
    m = new Map()
    spentEgress.set(id, m)
  }
  m.set(ip, until)
}

export function relayInfo(id) {
  return {
    egress: liveEgress.get(id) || "",
    instance: liveInstance.get(id) || "",
    spent: spentList(id).length,
    spentIps: spentList(id),
    bun: bunRelays.has(id),
  }
}

function trustedRuntime(header) {
  const h = String(header || "").toLowerCase()
  return h.startsWith("bun ") || h.startsWith("node-bun-ciphers ")
}

function isCoolingDown(r) {
  return (r.cooldownUntil || 0) > now() || (r.exhaustedUntil || 0) > now()
}

function canRotateRelay(relay) {
  return bunRelays.has(relay.id) || relay.platform === "vercel" || SERVICE_PLATFORMS.has(relay.platform)
}

function hasRelayCapacity() {
  return state.relays.some((r) => r.enabled !== false)
}

function isRelayRoutingActive() {
  return state.enabled && hasRelayCapacity()
}

const DIRECT_ROUTE = Object.freeze({
  id: "direct",
  name: "Direct connection",
  platform: "direct",
  url: "",
  region: "",
  runtime: "system",
  buffered: false,
  enabled: true,
  status: "healthy",
  lastError: "",
  lastEgress: "",
  lastInstance: "",
  spentCount: 0,
  spentIps: [],
  cooldownUntil: 0,
  exhaustedUntil: 0,
})

let roundRobinIndex = 0
function candidateRoutes() {
  const enabled = [...state.relays.filter((r) => r.enabled !== false)]
  if (state.allowDirect) enabled.push(DIRECT_ROUTE)
  const healthy = enabled.filter((r) => r.platform === "direct" || !isCoolingDown(r))
  const pool = healthy.length > 0 ? healthy : enabled
  if (pool.length === 0) return []

  if (state.rotate && pool.length > 1) {
    const start = roundRobinIndex % pool.length
    roundRobinIndex = (roundRobinIndex + 1) % pool.length
    return [...pool.slice(start), ...pool.slice(0, start)]
  }

  const active = pool.find((r) => r.id === state.activeId) || pool[0]
  if (state.exhaustedFailover === false) return [active]
  return [active, ...pool.filter((r) => r.id !== active.id)]
}

async function relayControl(relay, control, extraHeaders = {}) {
  const r = await fetch(relay.url, {
    headers: {
      "x-relay-key": relay.token || "",
      "x-relay-control": control,
      ...extraHeaders,
    },
    signal: AbortSignal.timeout(10000),
  })
  if (!r.ok) {
    await r.body?.cancel().catch(() => {})
    throw new Error(`HTTP ${r.status}`)
  }
  return await r.json()
}

async function restartContainerService(relay) {
  const token = state.savedTokens?.[relay.platform] || ""
  if (token.length < 8 || !relay.serviceId) return false
  const auth = bearerJson(token)
  const secrets = [token, relay.token]
  try {
    if (relay.platform === "railway") {
      const data = await platformApi(
        "Railway",
        "https://backboard.railway.com/graphql/v2",
        {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            query: `mutation($serviceId: String!, $environmentId: String!) { serviceInstanceRedeploy(serviceId: $serviceId, environmentId: $environmentId) }`,
            variables: { serviceId: relay.serviceId, environmentId: relay.environmentId || "" },
          }),
        },
        secrets,
        [],
        "en",
      )
      if (Array.isArray(data?.errors) && data.errors.length) return false
      return true
    }
  } catch {
    return false
  }
  return false
}

// Moves a relay to a fresh instance. `record` false: the caller is still
// deciding what to show for this relay (a test in progress) and writes the
// address itself when it is done, instead of the row changing mid-test.
export function rotateRelayInstance(relay, { record = true } = {}) {
  const running = rotating.get(relay.id)
  if (running) return running
  const job = (async () => {
    let before
    try {
      before = await relayControl(relay, "ping")
      if (SERVICE_PLATFORMS.has(relay.platform)) {
        const restarted = await restartContainerService(relay)
        if (!restarted) await relayControl(relay, "recycle", { "x-relay-exit": "1" }).catch(() => {})
      } else {
        await relayControl(relay, "recycle")
      }
    } catch {
      return false
    }
    const attempts = SERVICE_PLATFORMS.has(relay.platform) ? 24 : 10
    const firstDelay = SERVICE_PLATFORMS.has(relay.platform) ? 3000 : 1200
    for (let i = 0; i < attempts; i++) {
      await sleep(i ? 1000 : firstDelay)
      try {
        const p = await relayControl(relay, "ping")
        if (p.instance && p.instance !== before.instance && !spentList(relay.id).includes(p.egress)) {
          if (record && p.egress) {
            liveEgress.set(relay.id, p.egress)
            relay.lastEgress = p.egress
          }
          if (record && p.instance) {
            liveInstance.set(relay.id, p.instance)
            relay.lastInstance = p.instance
          }
          logRelayEvent("info", `Relay "${relay.name}" recycled and received a new IP`, {
            relayId: relay.id,
            oldIp: before.egress,
            newIp: p.egress,
          })
          return true
        }
      } catch {
      }
    }
    return false
  })().finally(() => rotating.delete(relay.id))
  rotating.set(relay.id, job)
  return job
}

function buildDirectRequest(targetUrl, method, incomingHeaders, bodyBuffer) {
  const headers = new Headers()
  for (const [k, v] of Object.entries(incomingHeaders || {})) {
    if (v === undefined || v === null) continue
    const lower = k.toLowerCase()
    if (lower === "host" || lower === "content-length" || lower === "connection") continue
    if (Array.isArray(v)) headers.set(k, v.join(", "))
    else headers.set(k, String(v))
  }
  return {
    url: targetUrl,
    init: {
      method,
      headers,
      body:
        ["GET", "HEAD"].includes(String(method).toUpperCase()) || !bodyBuffer?.length
          ? undefined
          : bodyBuffer,
      redirect: "manual",
    },
  }
}

function buildRelayRequest(targetUrl, method, incomingHeaders, bodyBuffer, relay, { avoidSpent = false } = {}) {
  const target = new URL(targetUrl)
  const headers = new Headers()
  for (const [k, v] of Object.entries(incomingHeaders || {})) {
    if (v === undefined || v === null) continue
    const lower = k.toLowerCase()
    if (lower === "host" || lower === "content-length" || lower === "connection") continue
    if (Array.isArray(v)) headers.set(k, v.join(", "))
    else headers.set(k, String(v))
  }
  headers.set("x-relay-target", target.origin)
  headers.set("x-relay-path", target.pathname + target.search)
  if (relay.token) headers.set("x-relay-key", relay.token)
  const avoid = avoidSpent ? [] : spentList(relay.id)
  if (avoid.length > 0 && canRotateRelay(relay)) {
    headers.set("x-relay-avoid", avoid.join(","))
  }
  return {
    url: relay.url,
    init: {
      method,
      headers,
      body: ["GET", "HEAD"].includes(method.toUpperCase()) || !bodyBuffer?.length ? undefined : bodyBuffer,
      redirect: "manual",
    },
  }
}

export async function forwardViaRelays(targetUrl, method, incomingHeaders, bodyBuffer, lang = "en", signal = undefined) {
  const target = new URL(targetUrl)
  const candidates = candidateRoutes()
  const active = isRelayRoutingActive()
  // When the caller aborts (client disconnect or Stop), the upstream fetch
  // must stop too instead of hanging until its own timeout.
  const withSignal = (spec) => (signal ? { ...spec, init: { ...spec.init, signal } } : spec)

  if (!active || candidates.length === 0) {
    if (active && candidates.length === 0 && !state.allowDirect) {
      const reason = tr(lang, "No active relay can carry this destination and direct connections are disabled", "هیچ رلهٔ فعالی برای این مقصد وجود ندارد و اتصال مستقیم غیرفعال است")
      recordRouteOutcome({ mode: "blocked", status: 0, blocked: true, blockedReason: reason })
      throw new Error(reason)
    }
    const directSpec = withSignal(buildDirectRequest(targetUrl, method, incomingHeaders, bodyBuffer))
    const directRes = await fetch(directSpec.url, directSpec.init)
    recordRouteOutcome({
      mode: "direct",
      relayId: "",
      relayName: "",
      platform: "direct",
      region: "",
      egress: "",
      status: directRes.status,
      blocked: directRes.status === 429 || directRes.status === 403,
      blockedReason:
        directRes.status === 429
          ? tr(lang, "Rate limit (429) on the direct connection", "محدودیت مصرف ۴۲۹ روی اتصال مستقیم")
          : directRes.status === 403
            ? tr(lang, "Access blocked (403) on the direct connection", "دسترسی مسدود شده (۴۰۳) روی اتصال مستقیم")
            : "",
    })
    return directRes
  }

  const maxSpins = Math.max(0, Math.min(10, Number(state.relayRotations ?? 4)))
  let lastResponse = null
  let lastError = null

  for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
    const relay = candidates[cIdx]
    const hasMoreCandidates = cIdx < candidates.length - 1
    const startMs = now()
    for (let spin = 0; spin <= maxSpins; spin++) {
      const isDirect = relay.platform === "direct"
      const reqSpec = withSignal(
        isDirect
          ? buildDirectRequest(targetUrl, method, incomingHeaders, bodyBuffer)
          : buildRelayRequest(targetUrl, method, incomingHeaders, bodyBuffer, relay),
      )
      let response
      try {
        response = await fetch(reqSpec.url, reqSpec.init)
      } catch (err) {
        lastError = err
        // The caller dropped the request (Stop button, closed tab, a client
        // timeout): we cancelled the upstream call ourselves. That says
        // nothing about the relay, so it must not be recorded against it as
        // "unreachable" — a whole pool used to turn red after one abandoned
        // long request.
        if (signal?.aborted) {
          throw err
        }
        if (isDirect) {
          logRelayEvent("warn", "Direct connection failed", {
            error: String(err?.message || err).slice(0, 160),
          })
          break
        }
        const canRotate = canRotateRelay(relay)
        if (canRotate && spin < maxSpins && (await rotateRelayInstance(relay))) {
          continue
        }
        relay.status = "unreachable"
        relay.lastError = String(err?.message || err).slice(0, 160)
        relay.failures = (relay.failures || 0) + 1
        if (relay.failures >= 3) {
          relay.cooldownUntil = now() + 60000
        }
        recordStat(relay, hasMoreCandidates ? "redirected" : "failed")
        saveState()
        logRelayEvent("warn", `Connection error for relay "${relay.name}"`, { relayId: relay.id, error: relay.lastError })
        break
      }

      if (isDirect) {
        const status = response.status
        const blocked = status === 403 || status === 429
        recordRouteOutcome({
          mode: "direct",
          relayId: "",
          relayName: "",
          platform: "direct",
          region: "",
          egress: "",
          status,
          blocked,
          blockedReason:
            status === 429
              ? tr(lang, "Rate limit (429) on the direct connection", "محدودیت مصرف ۴۲۹ روی اتصال مستقیم")
              : status === 403
                ? tr(lang, "Access blocked (403) on the direct connection", "دسترسی مسدود شده (۴۰۳) روی اتصال مستقیم")
                : "",
        })
        if ((status === 429 || status >= 500) && hasMoreCandidates) {
          if (lastResponse) await lastResponse.body?.cancel().catch(() => {})
          lastResponse = response
          break
        }
        if (!blocked && status < 500 && state.activeId !== "direct" && !state.rotate) {
          const preferred = candidates.find((r) => r.id === state.activeId)
          if (!state.activeId || preferred) state.activeId = "direct"
        }
        saveState()
        return response
      }

      const egress = response.headers.get("x-relay-egress") || ""
      const inst = response.headers.get("x-relay-instance") || ""
      const rt = response.headers.get("x-relay-runtime") || ""
      const isBun = !!egress && trustedRuntime(rt)
      if (egress) {
        liveEgress.set(relay.id, egress)
        relay.lastEgress = egress
      }
      if (inst) {
        liveInstance.set(relay.id, inst)
        relay.lastInstance = inst
      }
      if (isBun) bunRelays.add(relay.id)

      if (response.headers.get("x-relay-rotate") === "1") {
        await response.body?.cancel().catch(() => {})
        if (spin < maxSpins && (await rotateRelayInstance(relay))) {
          continue
        }
        break
      }

      if (!isBun && [500, 502, 503, 504].includes(response.status) && spin < maxSpins && canRotateRelay(relay)) {
        if (await rotateRelayInstance(relay)) {
          await response.body?.cancel().catch(() => {})
          continue
        }
      }

      if (response.status === 429) {
        let errText = ""
        try {
          errText = (await response.clone().text()).slice(0, 2000)
        } catch {}
        const ex = detectExhaustionFromBody(429, response.headers.get("retry-after"), errText)
        if (ex) {
          markSpent(relay.id, egress, ex.until)
        }
        logRelayEvent("warn", `Rate limit (429) on relay "${relay.name}"${egress ? ` (IP: ${egress})` : ""}`, {
          relayId: relay.id,
          egress,
        })

        const canRotate = isBun || canRotateRelay(relay)
        if (canRotate && spin < maxSpins) {
          if (await rotateRelayInstance(relay)) {
            await response.body?.cancel().catch(() => {})
            continue
          }
        }

        relay.exhaustedUntil = ex ? ex.until : now() + 10 * 60 * 1000
        relay.status = "exhausted"
        recordStat(relay, ex?.refused ? "refused" : "limited")
        if (hasMoreCandidates) recordStat(relay, "redirected")
        saveState()
        if (lastResponse) await lastResponse.body?.cancel().catch(() => {})
        lastResponse = response
        break
      }

      if (response.status === 401) {
        const txt = await response.clone().text().catch(() => "")
        if (/Unauthorized relay request/i.test(txt)) {
          relay.status = "auth_error"
          relay.lastError = tr(lang, "The relay access token is invalid (HTTP 401)", "توکن دسترسی رله نامعتبر است (HTTP 401)")
          relay.cooldownUntil = now() + 5 * 60 * 1000
          recordStat(relay, hasMoreCandidates ? "redirected" : "failed")
          saveState()
          if (lastResponse) await lastResponse.body?.cancel().catch(() => {})
          lastResponse = response
          break
        }
      }

      if (response.status === 403) {
        recordStat(relay, "refused")
      } else if (response.status >= 500) {
        recordStat(relay, hasMoreCandidates ? "redirected" : "failed")
      } else {
        recordStat(relay, "ok")
      }

      relay.latency = now() - startMs
      relay.status = "healthy"
      relay.lastError = ""
      relay.failures = 0
      relay.cooldownUntil = 0
      relay.exhaustedUntil = 0
      if (state.activeId !== relay.id && !state.rotate) {
        const preferred = candidates.find((r) => r.id === state.activeId)
        if (!state.activeId || preferred) state.activeId = relay.id
      }
      recordRouteOutcome({
        mode: "relay",
        relayId: relay.id,
        relayName: relay.name,
        platform: relay.platform,
        region: relay.region || "",
        egress: egress || relay.lastEgress || "",
        status: response.status,
        blocked: response.status === 403,
        blockedReason:
          response.status === 403
            ? tr(lang, `The destination rejected the request (403 on ${relay.name})`, `درخواست توسط سرور مقصد رد شد (۴۰۳ روی ${relay.name})`)
            : "",
      })
      saveState()
      return response
    }
  }

  if (lastResponse) {
    recordRouteOutcome({
      mode: "blocked",
      status: lastResponse.status || 429,
      blocked: true,
      blockedReason:
        lastResponse.status === 429
          ? tr(lang, "All active relays reached the 429 rate limit", "همهٔ رله‌های فعال به سقف محدودیت ۴۲۹ رسیده‌اند")
          : tr(lang, `Relay communication error (HTTP ${lastResponse.status})`, `خطای ارتباط با رله‌ها (HTTP ${lastResponse.status})`),
    })
    return lastResponse
  }
  recordRouteOutcome({
    mode: "blocked",
    status: 0,
    blocked: true,
    blockedReason: tr(lang, "No active relay is available and direct connections are disabled", "هیچ رلهٔ فعالی در دسترس نیست و اتصال مستقیم غیرفعال است"),
  })
  throw lastError || new Error(tr(lang, "No active relay is available", "هیچ رلهٔ فعالی در دسترس نیست"))
}

function createZip(files) {
  const parts = []
  const central = []
  let offset = 0
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name)
    const data = Buffer.from(content)
    const crc = zlib.crc32(data) >>> 0
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0x21, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)

    const dir = Buffer.alloc(46)
    dir.writeUInt32LE(0x02014b50, 0)
    dir.writeUInt16LE(20, 4)
    dir.writeUInt16LE(20, 6)
    dir.writeUInt16LE(0x0800, 8)
    dir.writeUInt16LE(0x21, 14)
    dir.writeUInt32LE(crc, 16)
    dir.writeUInt32LE(data.length, 20)
    dir.writeUInt32LE(data.length, 24)
    dir.writeUInt16LE(nameBuf.length, 28)
    dir.writeUInt32LE(offset, 42)

    parts.push(local, nameBuf, data)
    central.push(dir, nameBuf)
    offset += 30 + nameBuf.length + data.length
  }
  const dirBuf = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(Object.keys(files).length, 8)
  end.writeUInt16LE(Object.keys(files).length, 10)
  end.writeUInt32LE(dirBuf.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, dirBuf, end])
}

function slug(value, fallback) {
  const s = String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
  return s || `${fallback}-${crypto.randomBytes(2).toString("hex")}`
}

// A batch deploy sends the same prefix for every region, so each region needs
// its own project name: the prefix, the region code, and a short random tail
// keep repeated runs from landing in the same Vercel project. A single deploy
// keeps the exact name the user typed, or gets a region-coded default.
function deployProjectName(value, region, fallbackPrefix, batch) {
  const raw = String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
  const tail = crypto.randomBytes(2).toString("hex")
  if (!batch) return raw || `${fallbackPrefix}-${region}-${tail}`
  let stem = raw || fallbackPrefix
  if (region && stem.endsWith(`-${region}`)) stem = stem.slice(0, -(region.length + 1))
  return `${stem}-${region}-${tail}`.slice(0, 60)
}

function cleanReason(data, text, secrets) {
  const found =
    data?.errors?.[0]?.message ||
    data?.error?.message ||
    (typeof data?.error === "string" ? data.error : "") ||
    data?.message ||
    (Array.isArray(data?.errors) && typeof data.errors[0] === "string" ? data.errors[0] : "") ||
    text
  return secrets
    .filter(Boolean)
    .reduce((s, x) => s.split(x).join("***"), String(found))
    .replace(/\s+/g, " ")
    .slice(0, 300)
}

async function platformApi(label, url, init, secrets, okStatuses = [], lang = "en") {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(90000) }).catch((e) => {
    throw new Error(
      tr(
        lang,
        `Could not connect to ${label}: ${cleanReason(undefined, String(e?.message || e), secrets)}`,
        `امکان اتصال به ${label} نبود: ${cleanReason(undefined, String(e?.message || e), secrets)}`,
      ),
    )
  })
  const text = await r.text()
  let data
  try {
    data = JSON.parse(text)
  } catch {
    data = undefined
  }
  if (!r.ok && !okStatuses.includes(r.status)) {
    throw new Error(
      tr(
        lang,
        `${label} rejected the request (HTTP ${r.status}): ${cleanReason(data, text, secrets)}`,
        `${label} درخواست را رد کرد (HTTP ${r.status}): ${cleanReason(data, text, secrets)}`,
      ),
    )
  }
  return data ?? {}
}

const bearerJson = (token, extra = {}) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
  ...extra,
})

function resolvePlatformToken(platform, input) {
  const direct = String(input?.token || input?.apiToken || "").trim()
  if (direct.length >= 8) {
    if (input?.remember) {
      state.savedTokens = state.savedTokens || {}
      state.savedTokens[platform] = direct
      saveState()
    }
    return direct
  }
  if (input?.useSaved && state.savedTokens?.[platform]) {
    return state.savedTokens[platform]
  }
  return ""
}

export function forgetSavedToken(platform, lang = "en") {
  if (!PLATFORMS.includes(platform)) {
    throw new Error(tr(lang, "Invalid platform.", "پلتفرم نامعتبر است."))
  }
  state.savedTokens = state.savedTokens || {}
  state.savedTokens[platform] = ""
  saveState()
  return getPublicState()
}

const PLAN_LIMITS = {
  hobby: { regionsPerProject: 1, deploymentsPerDay: 100, projects: 200 },
  pro: { regionsPerProject: 5, deploymentsPerDay: 6000, projects: null },
  enterprise: { regionsPerProject: 99, deploymentsPerDay: 24000, projects: null },
}

const RAILWAY_POOL_TAG = "opencode-chat-relay-pool"

function railwayProjectName() {
  return `opencode-relay-${crypto.randomBytes(4).toString("hex")}`
}

function relayServiceName(base, region) {
  const stem = String(base || "relay")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 30) || "relay"
  const tag = region ? `-${String(region).toLowerCase()}` : ""
  const uniq = crypto.randomBytes(3).toString("hex")
  return `${stem}${tag}-${uniq}`.slice(0, 60)
}

const RAILWAY_REGIONS = [
  { id: "iad", label: "US East — Virginia" },
  { id: "sfo", label: "US West — California" },
  { id: "pdx", label: "US West — Oregon" },
  { id: "ams", label: "Europe — Amsterdam" },
  { id: "sin", label: "Asia — Singapore" },
]

export async function inspectVercelPlan(input) {
  const token = resolvePlatformToken("vercel", input)
  if (token.length < 8) {
    throw new Error(tr(input, "Please enter a Vercel API token.", "لطفاً توکن API ورسل را وارد کنید."))
  }
  const headers = { authorization: `Bearer ${token}` }
  const secrets = [token]
  const teamsRes = await platformApi("Vercel", "https://api.vercel.com/v2/teams", { headers }, secrets, [], input?.lang)
  const teams = teamsRes.teams || []
  const team = input?.teamId ? teams.find((t) => t.id === input.teamId || t.slug === input.teamId) : teams[0]
  let plan = String(team?.billing?.plan || "").toLowerCase()
  if (!plan) {
    try {
      const userRes = await platformApi("Vercel", "https://api.vercel.com/v2/user", { headers }, secrets, [], input?.lang)
      plan = String(userRes?.user?.billing?.plan || "hobby").toLowerCase()
    } catch {
      plan = "hobby"
    }
  }
  const scope = team?.id ? `&teamId=${encodeURIComponent(team.id)}` : ""
  const list = await platformApi("Vercel", `https://api.vercel.com/v9/projects?limit=100${scope}`, { headers }, secrets, [], input?.lang)
  return {
    plan,
    team: String(team?.slug || ""),
    teams: teams.length,
    projects: (list.projects || []).length,
    projectsMore: Boolean(list.pagination?.next),
    limits: PLAN_LIMITS[plan] || PLAN_LIMITS.hobby,
  }
}

// Vercel's own compute regions (vercel.com/docs/regions#region-list). Vercel
// refuses a deployment that names any other code with "Invalid region
// selector", and a code that merely looks like one ("tpe1") used to pass the
// old shape check and fail only after the upload.
const VERCEL_REGIONS = ["arn1", "bom1", "cdg1", "cle1", "cpt1", "dub1", "fra1", "gru1", "hkg1", "hnd1", "iad1", "icn1", "kix1", "lhr1", "pdx1", "sfo1", "sin1", "syd1", "yul1"]

// No region means Vercel's usual default for this app (Frankfurt); a region
// that is not one of Vercel's is refused here, before anything is uploaded.
function vercelRegion(input) {
  const raw = String(input.region ?? "").trim().toLowerCase()
  if (!raw) return "fra1"
  if (VERCEL_REGIONS.includes(raw)) return raw
  throw new Error(
    tr(
      input,
      `Vercel has no region "${raw}". Choose one of the listed regions.`,
      `ورسل منطقه‌ای با کد «${raw}» ندارد. یکی از منطقه‌های فهرست را انتخاب کن.`,
    ),
  )
}

async function deployVercel(input, access) {
  const region = vercelRegion(input)
  const name = deployProjectName(input.name, region, "opencode-relay", Boolean(input.batch))
  const secrets = [input.token, access]
  const team = input.teamId ? `&teamId=${encodeURIComponent(input.teamId)}` : ""
  const node = input.runtime === "node"
  const config = JSON.stringify({
    ...(node ? {} : { bunVersion: "1.x" }),
    regions: [region],
    rewrites: [{ source: "/(.*)", destination: "/api/relay" }],
    functions: { "api/relay.js": { maxDuration: 300 } },
  })
  const created = await platformApi(
    "Vercel",
    `https://api.vercel.com/v13/deployments?skipAutoDetectionConfirmation=1${team}`,
    {
      method: "POST",
      headers: bearerJson(input.token),
      body: JSON.stringify({
        name,
        target: "production",
        regions: [region],
        projectSettings: { framework: null, serverlessFunctionRegion: region },
        env: { OPENCODE_CHAT_RELAY_TOKEN: access },
        files: [
          { file: "api/relay.js", data: VERCEL_SOURCE, encoding: "utf-8" },
          { file: "vercel.json", data: config, encoding: "utf-8" },
          {
            file: "package.json",
            data: JSON.stringify({ name, ...(node ? { type: "module" } : {}), private: true }),
            encoding: "utf-8",
          },
        ],
      }),
    },
    secrets,
    [],
    input?.lang,
  )
  let d = created
  const until = now() + 120000
  while (d.readyState !== "READY" && now() < until) {
    if (d.readyState === "ERROR" || d.readyState === "CANCELED") {
      throw new Error(
        tr(input, `Failed to create the relay on Vercel (${d.readyState})`, `خطا در ساخت رله روی Vercel (${d.readyState})`),
      )
    }
    await sleep(2000)
    d = await platformApi(
      "Vercel",
      `https://api.vercel.com/v13/deployments/${created.id}?${team.slice(1)}`,
      { headers: bearerJson(input.token) },
      secrets,
      [],
      input?.lang,
    )
  }
  if (d.readyState !== "READY") {
    throw new Error(
      tr(input, "Deployment to Vercel took more than 2 minutes.", "استقرار در Vercel بیش از ۲ دقیقه طول کشید."),
    )
  }
  const alias =
    (d.alias || []).find((a) => a.endsWith(".vercel.app") && !/-[a-z0-9]{9}-/.test(a)) ||
    (d.alias || [])[0] ||
    d.url
  return {
    name,
    url: `https://${alias}`,
    buffered: false,
    runtime: node ? "node-bun-ciphers" : "bun",
    region,
    // The deployment name is the project name Vercel created, which is what a
    // later delete has to target.
    projectName: String(created?.name || name),
    teamId: input.teamId ? String(input.teamId) : "",
  }
}

async function deployNetlify(input, access) {
  const secrets = [input.token, access]
  const auth = bearerJson(input.token)
  const base = "https://api.netlify.com/api/v1"
  let site
  let name = slug(input.name, "opencode-relay")
  for (let tries = 0; tries < 3 && !site?.id; tries++) {
    const r = await fetch(`${base}/sites`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name }),
      signal: AbortSignal.timeout(60000),
    })
    const text = await r.text()
    let data
    try {
      data = JSON.parse(text)
    } catch {
      data = {}
    }
    if (r.ok) site = data
    else if (r.status === 422) name = `${slug(input.name, "opencode-relay")}-${crypto.randomBytes(2).toString("hex")}`
    else
      throw new Error(
        tr(
          input,
          `Netlify rejected the request (HTTP ${r.status}): ${cleanReason(data, text, secrets)}`,
          `Netlify درخواست را رد کرد (HTTP ${r.status}): ${cleanReason(data, text, secrets)}`,
        ),
      )
  }
  if (!site?.id) throw new Error(tr(input, "Netlify did not accept the site name.", "Netlify نام سایت را نپذیرفت."))
  try {
    await platformApi(
      "Netlify",
      `${base}/sites/${site.id}`,
      { method: "PATCH", headers: auth, body: JSON.stringify({ sso_login: false }) },
      secrets,
      [],
      input?.lang,
    )
    await platformApi(
      "Netlify",
      `${base}/accounts/${site.account_id || site.account_slug}/env?site_id=${site.id}`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify([{ key: "OPENCODE_CHAT_RELAY_TOKEN", values: [{ value: access, context: "all" }] }]),
      },
      secrets,
      [],
      input?.lang,
    )
    const html = "<!doctype html><title>OpenCode Relay</title>"
    const fn = createZip({ "relay.js": NETLIFY_SOURCE })
    const deploy = await platformApi(
      "Netlify",
      `${base}/sites/${site.id}/deploys`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          files: { "/index.html": crypto.createHash("sha1").update(html).digest("hex") },
          functions: { relay: crypto.createHash("sha256").update(fn).digest("hex") },
        }),
      },
      secrets,
      [],
      input?.lang,
    )
    const octet = { authorization: `Bearer ${input.token}`, "content-type": "application/octet-stream" }
    if ((deploy.required || []).length) {
      await platformApi(
        "Netlify",
        `${base}/deploys/${deploy.id}/files/index.html`,
        { method: "PUT", headers: octet, body: html },
        secrets,
        [],
        input?.lang,
      )
    }
    await platformApi(
      "Netlify",
      `${base}/deploys/${deploy.id}/functions/relay?runtime=js`,
      { method: "PUT", headers: octet, body: fn },
      secrets,
      [],
      input?.lang,
    )
    let d = deploy
    const until = now() + 120000
    while (d.state !== "ready" && now() < until) {
      if (d.state === "error") {
        throw new Error(
          tr(
            input,
            `Failed to publish the relay on Netlify: ${cleanReason(undefined, d.error_message || "deploy error", secrets)}`,
            `خطا در انتشار رله روی Netlify: ${cleanReason(undefined, d.error_message || "deploy error", secrets)}`,
          ),
        )
      }
      await sleep(2000)
      d = await platformApi("Netlify", `${base}/deploys/${deploy.id}`, { headers: auth }, secrets, [], input?.lang)
    }
    if (d.state !== "ready")
      throw new Error(
        tr(input, "Deployment to Netlify took more than 2 minutes.", "استقرار در Netlify بیش از ۲ دقیقه طول کشید."),
      )
  } catch (e) {
    await fetch(`${base}/sites/${site.id}`, { method: "DELETE", headers: auth, signal: AbortSignal.timeout(30000) }).catch(() => {})
    throw e
  }
  const host = String(site.default_domain || site.ssl_url?.replace(/^https:\/\//, "") || `${name}.netlify.app`)
  return {
    name,
    url: `https://${host}/.netlify/functions/relay`,
    buffered: true,
    runtime: "node-bun-ciphers",
    siteId: String(site.id),
  }
}

const SERVICE_FILES = {
  "node-service-relay.js": SERVICE_SOURCE,
  "package.json": SERVICE_PACKAGE,
  Dockerfile: SERVICE_DOCKERFILE,
}

function createTarGz(files = SERVICE_FILES) {
  const parts = []
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content)
    const header = Buffer.alloc(512)
    header.write(name, 0, 100, "utf8")
    header.write("000644 ", 100, 8, "ascii") // mode
    header.write("000000 ", 108, 8, "ascii") // uid
    header.write("000000 ", 116, 8, "ascii") // gid
    header.write(data.length.toString(8).padStart(11, "0") + " ", 124, 12, "ascii")
    header.write(Math.floor(now() / 1000).toString(8).padStart(11, "0") + " ", 136, 12, "ascii")
    header.write("        ", 148, 8, "ascii") // checksum placeholder
    header.write("0", 156, 1, "ascii") // regular file
    header.write("ustar\u000000", 257, 8, "ascii")
    let sum = 0
    for (const byte of header) sum += byte
    header.write(sum.toString(8).padStart(6, "0") + "\u0000 ", 148, 8, "ascii")
    parts.push(header, data)
    const pad = (512 - (data.length % 512)) % 512
    if (pad) parts.push(Buffer.alloc(pad))
  }
  parts.push(Buffer.alloc(1024)) // two empty blocks end a tar
  return zlib.gzipSync(Buffer.concat(parts))
}

async function deployRailway(input, access) {
  const secrets = [input.token, access]
  const gqlUrl = "https://backboard.railway.com/graphql/v2"
  const auth = bearerJson(input.token)
  const name = slug(input.name, "opencode-relay")

  const gql = async (label, query, variables) => {
    const data = await platformApi(
      label,
      gqlUrl,
      { method: "POST", headers: auth, body: JSON.stringify({ query, variables }) },
      secrets,
      [],
      input?.lang,
    )
    if (Array.isArray(data?.errors) && data.errors.length) {
      throw new Error(`${label}: ${data.errors[0]?.message || "request failed"}`)
    }
    return data?.data ?? {}
  }

  let workspaceId = String(input.workspaceId || "").trim()
  if (!workspaceId) {
    const me = await gql("Railway", "query { me { workspaces { id } } }", {}).catch(() => null)
    workspaceId = String(me?.me?.workspaces?.[0]?.id || "").trim()
  }

  let projectId = ""
  let environmentId = ""

  const listed = await gql(
    "Railway(list)",
    `query { me { workspaces { id projects { edges { node { id name description environments { edges { node { id name } } } } } } } } }`,
    {},
  ).catch(() => null)

  const wanted = String(input.projectId || "").trim()
  const projects = []
  for (const w of listed?.me?.workspaces ?? []) {
    for (const e of w.projects?.edges ?? []) projects.push(e.node)
  }
  const useProject = (p) => {
    projectId = String(p.id)
    environmentId = String(p.environments?.edges?.[0]?.node?.id || "")
  }
  const tagProject = async () => {
    await gql(
      "Railway(projectUpdate)",
      `mutation($id: String!, $input: ProjectUpdateInput!) { projectUpdate(id: $id, input: $input) { id } }`,
      { id: projectId, input: { description: RAILWAY_POOL_TAG } },
    ).catch(() => null)
  }

  const named = wanted ? projects.find((p) => p.id === wanted) : null
  const tagged = projects.find((p) => String(p.description || "").includes(RAILWAY_POOL_TAG))
  if (named) {
    useProject(named)
  } else if (tagged) {
    useProject(tagged)
  } else if (projects.length > 0) {
    useProject(projects[0])
    await tagProject()
  } else {
    const project = await gql(
      "Railway(projectCreate)",
      `mutation($input: ProjectCreateInput!) { projectCreate(input: $input) { id name environments { edges { node { id name } } } } }`,
      { input: { name: railwayProjectName(), ...(workspaceId ? { workspaceId } : {}) } },
    )
    projectId = String(project?.projectCreate?.id || "")
    if (!projectId) throw new Error(tr(input, "Railway did not return a project id.", "Railway شناسهٔ پروژه را برنگرداند."))
    environmentId = String(project?.projectCreate?.environments?.edges?.[0]?.node?.id || "")
    await tagProject()
  }

  const serviceName = relayServiceName(name, input.region)
  const created = await gql(
    "Railway(serviceCreate)",
    `mutation($input: ServiceCreateInput!) { serviceCreate(input: $input) { id name } }`,
    { input: { projectId, name: serviceName, ...(environmentId ? { environmentId } : {}) } },
  ).catch((err) => {
    throw new Error(
      tr(
        input,
        `Railway refused to add a relay service: ${err?.message || err}. A new Railway account may create 25 services per day, counted per account and including deleted ones. The counter resets within 24 hours of the first creation of the day; delete an old relay, or try again later.`,
        `Railway از افزودن سرویس رله خودداری کرد: ${err?.message || err}. هر حساب تازهٔ Railway روزانه ۲۵ سرویس می‌سازد و این شمارش به‌ازای حساب است و سرویس‌های حذف‌شده را هم می‌شمارد. شمارنده حداکثر ۲۴ ساعت بعد از اولین ساخت همان روز صفر می‌شود؛ یک رلهٔ قدیمی را حذف کنید یا بعداً دوباره امتحان کنید.`,
      ),
    )
  })
  const serviceId = String(created?.serviceCreate?.id || "")
  if (!serviceId) throw new Error(tr(input, "Railway did not return a service id.", "Railway شناسهٔ سرویس را برنگرداند."))

  const region = RAILWAY_REGIONS.some((r) => r.id === input.region) ? String(input.region) : ""
  if (region && environmentId) {
    await gql(
      "Railway(region)",
      `mutation($serviceId: String!, $environmentId: String!, $input: ServiceInstanceUpdateInput!) {
         serviceInstanceUpdate(serviceId: $serviceId, environmentId: $environmentId, input: $input)
       }`,
      {
        serviceId,
        environmentId,
        input: { multiRegionConfig: { [region]: { numReplicas: 1 } } },
      },
    )
  }

  await gql(
    "Railway(variables)",
    `mutation($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }`,
    {
      input: {
        projectId,
        environmentId,
        serviceId,
        variables: { OPENCODE_CHAT_RELAY_TOKEN: access },
        skipDeploys: true,
      },
    },
  )

  const tar = createTarGz()
  const upUrl = `https://backboard.railway.com/project/${projectId}/environment/${environmentId}/up?serviceId=${encodeURIComponent(serviceId)}&message=${encodeURIComponent("opencode-chat relay")}`
  const upRes = await fetch(upUrl, {
    method: "POST",
    headers: { authorization: `Bearer ${input.token}`, "content-type": "application/gzip" },
    body: tar,
    signal: AbortSignal.timeout(180000),
  }).catch((e) => {
    throw new Error(
      tr(input, `Could not upload the relay to Railway: ${e?.message || e}`, `بارگذاری رله روی Railway ممکن نشد: ${e?.message || e}`),
    )
  })
  if (!upRes.ok) {
    const text = await upRes.text().catch(() => "")
    throw new Error(
      tr(
        input,
        `Railway rejected the relay upload (HTTP ${upRes.status}): ${cleanReason(undefined, text, secrets)}`,
        `Railway بارگذاری رله را رد کرد (HTTP ${upRes.status}): ${cleanReason(undefined, text, secrets)}`,
      ),
    )
  }

  const domain = await gql(
    "Railway(domain)",
    `mutation($input: ServiceDomainCreateInput!) { serviceDomainCreate(input: $input) { domain } }`,
    { input: { serviceId, environmentId } },
  )
  const host = String(domain?.serviceDomainCreate?.domain || "")
  if (!host) throw new Error(tr(input, "Railway did not return a public domain.", "Railway دامنهٔ عمومی را برنگرداند."))

  return {
    name,
    url: `https://${host}`,
    buffered: false,
    runtime: "node-bun-ciphers",
    region: String(input.region || ""),
    serviceId,
    projectId,
    environmentId,
  }
}

async function verifyDeployedRelay(url, token, platform) {
  let status = 0
  let egress = ""
  let instance = ""
  // A fresh container service needs a few seconds to come up, so the service
  // platforms get more attempts and a longer interval than the others.
  const tries = SERVICE_PLATFORMS.has(platform) ? 20 : 6
  const interval = SERVICE_PLATFORMS.has(platform) ? 3000 : 2000
  for (let i = 0; i < tries; i++) {
    try {
      const headers =
        platform === "netlify"
          ? { "x-relay-key": token, "x-relay-target": "https://opencode.ai", "x-relay-path": "/inference/v1/models" }
          : { "x-relay-key": token, "x-relay-control": "ping" }
      const r = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(15000),
      })
      status = r.status
      egress = r.headers.get("x-relay-egress") || ""
      instance = r.headers.get("x-relay-instance") || ""
      if (r.ok) {
        try {
          const data = await r.json()
          if (data?.egress) egress = data.egress
          if (data?.instance) instance = data.instance
        } catch {}
        return { reachable: true, status, egress, instance }
      }
      await r.body?.cancel().catch(() => {})
    } catch {
      status = 0
    }
    await sleep(interval)
  }
  return { reachable: false, status, egress, instance }
}

export async function deployAndAddRelay(input) {
  if (!PLATFORMS.includes(input?.platform)) {
    throw new Error(
      tr(
        input,
        "Platform must be one of Vercel, Netlify or Railway.",
        "پلتفرم باید یکی از Vercel، Netlify یا Railway باشد.",
      ),
    )
  }
  const token = resolvePlatformToken(input.platform, input)
  if (token.length < 8) {
    throw new Error(tr(input, "Please enter the platform API token.", "لطفاً توکن API پلتفرم را وارد کنید."))
  }
  const deployInput = { ...input, token }
  const access = crypto.randomBytes(24).toString("base64url")
  const made =
    deployInput.platform === "netlify"
      ? await deployNetlify(deployInput, access)
      : deployInput.platform === "railway"
        ? await deployRailway(deployInput, access)
        : await deployVercel(deployInput, access)

  const check = await verifyDeployedRelay(made.url, access, deployInput.platform)
  const id = `relay-${crypto.randomBytes(4).toString("hex")}`
  const entry = {
    id,
    name: made.name,
    platform: deployInput.platform,
    url: made.url,
    token: access,
    // Kept per relay so a later delete can still reach the provider when the
    // user chose not to save the platform token. Without it, turning "remember"
    // off would make the deployed relay impossible to remove from the panel.
    apiToken: token,
    region: made.region || "",
    runtime: made.runtime,
    buffered: !!made.buffered,
    siteId: made.siteId || "",
    account: made.account || "",
    serviceId: made.serviceId || "",
    projectId: made.projectId || "",
    environmentId: made.environmentId || "",
    projectName: made.projectName || "",
    teamId: made.teamId || "",
    enabled: true,
    status: check.reachable ? "healthy" : `HTTP ${check.status || 0}`,
    lastEgress: check.egress || "",
    lastInstance: check.instance || "",
    createdAt: now(),
    stats: { ok: 0, refused: 0, limited: 0, redirected: 0, failed: 0, daily: {} },
  }
  if (check.egress) liveEgress.set(id, check.egress)
  if (check.instance) liveInstance.set(id, check.instance)
  if (made.runtime === "bun" || deployInput.platform === "vercel" || SERVICE_PLATFORMS.has(deployInput.platform)) bunRelays.add(id)
  state.relays.push(entry)
  if (!state.activeId) state.activeId = id
  saveState()
  logRelayEvent("info", `New relay "${entry.name}" deployed and enabled on ${deployInput.platform}`, {
    relayId: id,
    egress: entry.lastEgress,
  })
  return entry
}


// One attempt of a real completion through this relay only. Reaching a relay
// is not the same as a model answering through it (a rate-limited relay still
// serves the model list), so the relay test reports both.
async function relayModelAttempt(relay, { model, apiKey, reasoningEffort }) {
  const base = String(state.originalUrls?.opencode || DEFAULT_PROVIDER_URLS.opencode).replace(/\/+$/, "")
  const completion = {
    model,
    messages: [{ role: "user", content: "Reply with the single word: ok" }],
    max_tokens: 16,
    stream: false,
  }
  // The active chat session can carry a reasoning variant; without it the test
  // measures a different request than the one chat actually sends.
  if (reasoningEffort) completion.reasoning_effort = reasoningEffort
  const body = Buffer.from(JSON.stringify(completion))
  const spec = buildRelayRequest(
    `${base}/chat/completions`,
    "POST",
    {
      authorization: `Bearer ${apiKey || "public"}`,
      "content-type": "application/json",
      accept: "application/json",
      // The engine names itself on every request; a test that does not would
      // not be measuring the same thing as a chat.
      "user-agent": "opencode/relay-test",
      "x-opencode-client": "opencode-chat",
    },
    body,
    relay,
    { avoidSpent: true },
  )
  const started = now()
  let res
  try {
    res = await fetch(spec.url, { ...spec.init, signal: AbortSignal.timeout(45000) })
  } catch (e) {
    return { kind: "network", ok: false, status: 0, ms: now() - started, error: String(e?.message || e).slice(0, 160) }
  }
  const text = await res.text().catch(() => "")
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {}
  const content = data?.choices?.[0]?.message?.content
  const egress = res.headers.get("x-relay-egress") || ""
  const instance = res.headers.get("x-relay-instance") || ""
  // A relay that sits on an address known to be used up says so at once, without
  // calling the provider: it asks for another instance, it does not fail.
  if (res.status === 409 && res.headers.get("x-relay-rotate") === "1") {
    return { kind: "rotate", ok: false, status: 409, ms: now() - started, egress, instance }
  }
  if (res.ok && Array.isArray(data?.choices) && data.choices.length > 0) {
    return {
      kind: "ok",
      ok: true,
      status: res.status,
      ms: now() - started,
      egress,
      instance,
      model: String(data.model || model),
      reply: typeof content === "string" ? content.trim().slice(0, 80) : "",
      error: "",
    }
  }
  const error = res.status === 401 && /Unauthorized relay request/i.test(text)
    ? "relay token rejected"
    : cleanReason(data, text, [relay.token, relay.apiToken, apiKey])
  return {
    kind: res.status === 429 ? "limited" : "error",
    ok: false,
    status: res.status,
    ms: now() - started,
    egress,
    instance,
    model: String(data?.model || model),
    reply: "",
    error,
    retryAfter: res.headers.get("retry-after") || "",
  }
}

// Tests a relay the way a chat request actually uses it. A relay is a function:
// every test wakes a fresh instance, and the free tier of the provider limits
// by exit address, so one cold attempt used to report "HTTP 429" for a relay
// that chat serves fine a moment later. The chat path already handles this: on
// a 429 it marks the address as used up and moves to another instance, up to
// the configured number of rotations. The test now does exactly that, on this
// one relay only. What it learns about the provider is kept (an address that
// answered 429 is noted as used up, for the chat's benefit); what belongs to
// the user's routing is not touched: the primary route, the cooldowns and the
// statistics are what they were.
async function probeRelayInference(relay, { model, apiKey, reasoningEffort, lang }) {
  const maxSpins = Math.max(0, Math.min(10, Number(state.relayRotations ?? 4)))
  const canRotate = bunRelays.has(relay.id) || relay.platform === "vercel" || SERVICE_PLATFORMS.has(relay.platform)
  const attempts = []
  let last = null
  for (let spin = 0; spin <= maxSpins; spin++) {
    const attempt = await relayModelAttempt(relay, { model, apiKey, reasoningEffort })
    attempts.push(attempt)
    last = attempt
    if (attempt.kind === "ok") return { ...attempt, attempts: attempts.length, rotated: spin > 0 }
    if (attempt.kind === "network") break
    // A 429 here is evidence for THIS test only. The test must not add the
    // address to the chat path's used-up book, or a later test would start by
    // avoiding the address it is supposed to measure.
    if (attempt.kind === "limited") {
      if (canRotate && spin < maxSpins && (await rotateRelayInstance(relay, { record: false }))) continue
      break
    }
    if (attempt.kind === "rotate") {
      if (canRotate && spin < maxSpins && (await rotateRelayInstance(relay, { record: false }))) continue
      break
    }
    break
  }
  const limited = attempts.find((a) => a.kind === "limited")
  const rotated = attempts.some((a) => a.kind === "rotate")
  const network = attempts.some((a) => a.kind === "network")
  const total = attempts.reduce((n, a) => n + a.ms, 0)
  const out = {
    ok: false,
    status: last?.status ?? 0,
    ms: total,
    model,
    reply: "",
    attempts: attempts.length,
    rotated: attempts.length > 1,
    egress: last?.egress || "",
    instance: last?.instance || "",
  }
  if (limited) {
    out.status = 429
    out.error = limited.error || ""
  } else if (rotated) {
    // The relay itself said "this address is used up" and no fresh one was
    // found: a limit, the same as a 429, not a relay error.
    out.status = 429
    out.error = ""
  } else if (network) {
    out.status = 0
    out.error = last?.error || ""
  } else {
    out.error = last?.error || ""
  }
  return out
}

// Folds the model probe into the relay's status. The relay is healthy, and a
// limit on it is cleared, only when a model answered through it. Without a
// model probe the old rule stands: reachable means healthy.
function settleRelayTest(relay, inference, lang) {
  if (!inference) {
    relay.cooldownUntil = 0
    relay.exhaustedUntil = 0
    return
  }
  if (inference.ok) {
    relay.status = "healthy"
    relay.lastError = ""
    relay.cooldownUntil = 0
    relay.exhaustedUntil = 0
    return
  }
  const tries = inference.attempts > 1 ? ` (${inference.attempts} attempts, ${inference.rotated ? "with" : "without"} a new instance)` : ""
  const reason = inference.error ? `: ${inference.error}` : ""
  if (inference.status === 429) {
    relay.status = "HTTP 429"
    relay.lastError = inference.error
      ? tr(
          lang,
          `opencode.ai rate limit through this relay (HTTP 429)${tries}: ${inference.error}`,
          `محدودیت مصرف opencode.ai از طریق این رله (HTTP 429)${tries}: ${inference.error}`,
        )
      : tr(
          lang,
          `Every address this relay could get is rate limited (HTTP 429)${tries}`,
          `همهٔ آدرس‌هایی که این رله در اختیار داشت محدود بوده‌اند (HTTP 429)${tries}`,
        )
  } else if (inference.status > 0) {
    relay.status = `HTTP ${inference.status}`
    relay.lastError = tr(
      lang,
      `The model did not answer through this relay (HTTP ${inference.status})${reason}`,
      `مدل از طریق این رله جواب نداد (HTTP ${inference.status})${reason}`,
    )
  } else {
    // The ping just proved the relay is reachable; what failed is the model
    // call through it (a timeout, a reset), so say that instead.
    relay.status = "untested"
    relay.lastError = tr(
      lang,
      `The model did not answer through this relay (no HTTP status): ${inference.error}${tries}`,
      `مدل از طریق این رله جواب نداد (بدون کد HTTP): ${inference.error}${tries}`,
    )
  }
}

// Tests one relay. `options.model` (and optionally `options.apiKey`) adds a
// real model call through the relay after the reachability check; without a
// model the test only checks that the relay can be reached.
export async function testRelayById(id, lang = "en", options = {}) {
  const relay = state.relays.find((r) => r.id === id)
  if (!relay) throw new Error(tr(lang, "Relay not found.", "رله پیدا نشد."))
  const model = typeof options.model === "string" ? options.model.trim() : ""
  const apiKey = typeof options.apiKey === "string" ? options.apiKey : ""
  const reasoningEffort = typeof options.reasoningEffort === "string" ? options.reasoningEffort : ""

  const start = now()
  // From here until the model has answered the relay is "testing", whatever it
  // was before: a relay that reads healthy must not keep that while a new test
  // is on its way to a 429. One write here, one at the end.
  relay.status = "testing"
  relay.lastError = ""
  saveState()
  try {
    // Step 1: is the relay there at all? Its own ping answers with the
    // instance and the address that instance sends from. Nothing below writes
    // the relay's status until the model has answered, so a relay is never
    // shown as healthy between its ping and a rate-limited model answer.
    let reachable = false
    let runtime = ""
    let egress = ""
    let instance = ""
    const pingRes = await fetch(relay.url, {
      headers: {
        "x-relay-key": relay.token || "",
        "x-relay-control": "ping",
      },
      signal: AbortSignal.timeout(15000),
    })
    const rt = pingRes.headers.get("x-relay-runtime") || ""
    if (pingRes.ok && (pingRes.headers.get("content-type") || "").includes("json")) {
      const data = await pingRes.json().catch(() => ({}))
      if (data.egress || data.runtime) {
        reachable = true
        runtime = data.runtime || rt || relay.runtime
        egress = String(data.egress || "")
        instance = String(data.instance || "")
        if (trustedRuntime(runtime)) bunRelays.add(relay.id)
      }
    } else {
      await pingRes.body?.cancel().catch(() => {})
    }

    if (!reachable) {
      // The ping is not served (a relay behind Vercel's Deployment Protection
      // answers it with a login page, for example): ask for the model list
      // through the relay instead, which carries the relay's own headers.
      const catRes = await fetch(relay.url, {
        headers: {
          "x-relay-key": relay.token || "",
          "x-relay-target": "https://opencode.ai",
          "x-relay-path": "/inference/v1/models",
        },
        signal: AbortSignal.timeout(15000),
      })
      egress = catRes.headers.get("x-relay-egress") || ""
      instance = catRes.headers.get("x-relay-instance") || ""
      runtime = catRes.headers.get("x-relay-runtime") || ""
      await catRes.body?.cancel().catch(() => {})
      if (!catRes.ok) {
        relay.status = `HTTP ${catRes.status}`
        relay.lastError = tr(lang, `HTTP status code ${catRes.status}`, `کد وضعیت HTTP ${catRes.status}`)
        saveState()
        return { ok: false, status: catRes.status, error: relay.lastError }
      }
      if (egress && trustedRuntime(runtime)) bunRelays.add(relay.id)
    }

    // Step 2: a model call through the relay. It can move to another instance
    // (each instance sends from its own address), so the address the relay is
    // shown with comes from this answer, never from the ping.
    const inference = model ? await probeRelayInference(relay, { model, apiKey, reasoningEffort, lang }) : null
    const finalEgress = inference?.egress || egress
    const finalInstance = inference?.instance || instance
    if (finalEgress) {
      liveEgress.set(relay.id, finalEgress)
      relay.lastEgress = finalEgress
    }
    if (finalInstance) {
      liveInstance.set(relay.id, finalInstance)
      relay.lastInstance = finalInstance
    }
    relay.latency = inference?.ms || now() - start
    settleRelayTest(relay, inference, lang)
    saveState()
    const ok = inference ? inference.ok : true
    logRelayEvent(ok ? "info" : "warn", `Relay "${relay.name}" tested (${relay.latency}ms)`, {
      relayId: relay.id,
      egress: relay.lastEgress,
      model: inference?.model || "",
      inferenceStatus: inference?.status,
      attempts: inference?.attempts || 1,
    })
    return {
      ok,
      latency: relay.latency,
      egress: relay.lastEgress,
      instance: relay.lastInstance,
      runtime: runtime || relay.runtime,
      error: inference && !inference.ok ? relay.lastError : undefined,
      inference,
    }
  } catch (e) {
    relay.status = "unreachable"
    relay.lastError = String(e?.message || e).slice(0, 160)
    saveState()
    throw new Error(tr(lang, `Cannot reach the relay: ${relay.lastError}`, `عدم دسترسی به رله: ${relay.lastError}`))
  }
}

export async function recycleRelayById(id, lang = "en") {
  const relay = state.relays.find((r) => r.id === id)
  if (!relay) throw new Error(tr(lang, "Relay not found.", "رله پیدا نشد."))
  const ok = await rotateRelayInstance(relay)
  const info = relayInfo(relay.id)
  if (info.egress) relay.lastEgress = info.egress
  if (info.instance) relay.lastInstance = info.instance
  relay.cooldownUntil = 0
  relay.exhaustedUntil = 0
  if (ok) relay.status = "healthy"
  saveState()
  return {
    ok,
    egress: relay.lastEgress || info.egress,
    instance: relay.lastInstance || info.instance,
    spentCount: info.spent,
  }
}

// Removes the deployed resource on the platform itself, so deleting a relay in
// the panel does not leave a function or container running on the provider.
// Returns { removed, skipped, error }:
//   removed  the provider confirmed the resource is gone
//   skipped  nothing to remove, or no saved token to authenticate with
//   error    the provider refused; the caller keeps the relay so the user can
//            retry instead of silently orphaning a billed resource
async function removeDeployedRelay(relay, lang) {
  const platform = relay.platform
  const token = String(state.savedTokens?.[platform] || relay.apiToken || "")
  if (token.length < 8) {
    return { skipped: "no token was kept for this platform" }
  }
  const auth = bearerJson(token)
  const secrets = [token, relay.token]
  try {
    if (platform === "railway") {
      if (!relay.serviceId) return { skipped: "no Railway service id on this relay" }
      const data = await platformApi(
        "Railway",
        "https://backboard.railway.com/graphql/v2",
        {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            query: `mutation($id: String!) { serviceDelete(id: $id) }`,
            variables: { id: relay.serviceId },
          }),
        },
        secrets,
        [],
        lang,
      )
      if (Array.isArray(data?.errors) && data.errors.length) {
        throw new Error(String(data.errors[0]?.message || "Railway refused to delete the service"))
      }
      return { removed: true }
    }
    if (platform === "vercel") {
      // A Vercel deployment lives inside a project; deleting the project is
      // what actually stops it from being served and billed.
      const project = String(relay.projectName || relay.name || "")
      if (!project) return { skipped: "no Vercel project name on this relay" }
      const team = relay.teamId ? `?teamId=${encodeURIComponent(relay.teamId)}` : ""
      await platformApi(
        "Vercel",
        `https://api.vercel.com/v9/projects/${encodeURIComponent(project)}${team}`,
        { method: "DELETE", headers: auth },
        secrets,
        [404],
        lang,
      )
      return { removed: true }
    }
    if (platform === "netlify") {
      if (!relay.siteId) return { skipped: "no Netlify site id on this relay" }
      await platformApi(
        "Netlify",
        `https://api.netlify.com/api/v1/sites/${encodeURIComponent(relay.siteId)}`,
        { method: "DELETE", headers: auth },
        secrets,
        [404],
        lang,
      )
      return { removed: true }
    }
  } catch (e) {
    return { error: String(e?.message || e) }
  }
  return { skipped: "this platform has nothing to remove" }
}

export async function deleteRelayById(id, lang = "en") {
  const idx = state.relays.findIndex((r) => r.id === id)
  if (idx < 0) throw new Error(tr(lang, "Relay not found.", "رله پیدا نشد."))
  const removed = state.relays[idx]
  const remote = await removeDeployedRelay(removed, lang)
  if (remote.error) {
    throw new Error(
      tr(
        lang,
        `The relay was not deleted: ${remote.error}. Nothing was changed, so you can retry.`,
        `رله حذف نشد: ${remote.error}. چیزی تغییر نکرد، پس می‌توانید دوباره تلاش کنید.`,
      ),
    )
  }
  const at = state.relays.findIndex((r) => r.id === id)
  if (at < 0) throw new Error(tr(lang, "Relay not found.", "رله پیدا نشد."))
  state.relays.splice(at, 1)
  spentEgress.delete(id)
  liveEgress.delete(id)
  liveInstance.delete(id)
  bunRelays.delete(id)
  if (state.activeId === id) {
    state.activeId = state.relays.find((r) => r.enabled !== false)?.id || ""
  }
  if (!hasRelayCapacity()) state.enabled = false
  saveState()
  logRelayEvent(
    "info",
    remote.removed
      ? `Relay "${removed.name}" deleted here and on ${removed.platform}`
      : `Relay "${removed.name}" deleted here (${remote.skipped || "nothing to remove on the platform"})`,
  )
  return {
    removed: Boolean(remote.removed),
    skipped: remote.skipped || "",
    platform: removed.platform,
    name: removed.name,
  }
}

// Deletes several relays in one call, one after another, through the same
// path as the single delete: the platform copy goes first, and a relay whose
// provider refuses stays in the list. A refusal never stops the others, so
// the caller gets a per-relay result and can show exactly what is left.
export async function deleteRelaysById(ids, lang = "en") {
  const wanted = []
  for (const raw of Array.isArray(ids) ? ids : []) {
    // Relay ids are strings; anything else in the list is not an id.
    const id = typeof raw === "string" ? raw.trim() : ""
    if (id && !wanted.includes(id)) wanted.push(id)
  }
  const deleted = []
  const failed = []
  for (const id of wanted) {
    try {
      deleted.push({ id, ...(await deleteRelayById(id, lang)) })
    } catch (err) {
      failed.push({
        id,
        name: state.relays.find((r) => r.id === id)?.name || id,
        error: String(err?.message ?? err),
      })
    }
  }
  return { deleted, failed }
}

export function updateRelayConfig(patch) {
  if (typeof patch.enabled === "boolean") state.enabled = patch.enabled
  if (typeof patch.rotate === "boolean") {
    state.rotate = patch.rotate
    if (patch.rotate) state.activeId = ""
  }
  if (typeof patch.activeId === "string") {
    const id = patch.activeId.trim()
    if (!id) {
      state.activeId = ""
    } else if (id === "direct") {
      state.activeId = "direct"
      state.allowDirect = true
      state.rotate = false
    } else if (state.relays.some((r) => r.id === id && r.enabled !== false)) {
      state.activeId = id
      state.rotate = false
    } else {
      state.activeId = ""
    }
  }
  if (typeof patch.exhaustedFailover === "boolean") state.exhaustedFailover = patch.exhaustedFailover
  const directPatch =
    typeof patch.allowDirect === "boolean"
      ? patch.allowDirect
      : typeof patch.fallbackDirect === "boolean"
        ? patch.fallbackDirect
        : undefined
  if (directPatch !== undefined) {
    state.allowDirect = directPatch
    if (!state.allowDirect && state.activeId === "direct") state.activeId = ""
  }
  if (typeof patch.relayRotations === "number") {
    state.relayRotations = Math.max(0, Math.min(10, Math.round(patch.relayRotations)))
  }
  const provList = Array.isArray(patch.providers)
    ? patch.providers
    : Array.isArray(patch.routeProviders)
      ? patch.routeProviders
      : null
  if (provList) {
    state.providers = provList.map((x) => String(x).trim()).filter(Boolean)
  }
  if (patch.originalUrls && typeof patch.originalUrls === "object") {
    for (const [k, v] of Object.entries(patch.originalUrls)) {
      if (typeof v === "string" && v.startsWith("https://")) {
        state.originalUrls[k] = v.trim()
      }
    }
  }
  if (patch.relayToggle && typeof patch.relayToggle === "object") {
    const r = state.relays.find((x) => x.id === patch.relayToggle.id)
    if (r) {
      if (typeof patch.relayToggle.enabled === "boolean") r.enabled = patch.relayToggle.enabled
        if (patch.relayToggle.clearCooldown) {
          r.cooldownUntil = 0
          r.exhaustedUntil = 0
          r.failures = 0
          // Un-parking is not a test: the relay is healthy again only after a
          // model answers through it, so it waits as untested until then.
          r.status = "untested"
          spentEgress.delete(r.id)
          if (lastRouteInfo.blocked) {
            lastRouteInfo = { ...lastRouteInfo, blocked: false, blockedReason: "" }
          }
        }
    }
  }
  if (!hasRelayCapacity()) state.enabled = false
  saveState()
  return getPublicState()
}

export function getPublicState() {
  const activeId = (() => {
    const id = state.activeId
    if (!id || state.rotate) return ""
    if (id === "direct") return state.allowDirect ? "direct" : ""
    const relay = state.relays.find((r) => r.id === id)
    return relay && relay.enabled !== false ? id : ""
  })()
  return {
    enabled: state.enabled,
    active: isRelayRoutingActive(),
    activeId,
    rotate: state.rotate,
    exhaustedFailover: state.exhaustedFailover,
    allowDirect: state.allowDirect,
    relayRotations: state.relayRotations,
    providers: state.providers,
    originalUrls: state.originalUrls,
    savedTokens: {
      vercel: Boolean(state.savedTokens?.vercel),
      netlify: Boolean(state.savedTokens?.netlify),
      railway: Boolean(state.savedTokens?.railway),
    },
    savedAccount: state.savedAccount || "",
    lastRouteInfo,
    staleCode: Boolean(staleCodeHint),
    relays: state.relays.map((r) => {
      const info = relayInfo(r.id)
      const s7 = aggregateWindowStats(r, 7)
      const s30 = aggregateWindowStats(r, 30)
      return {
        id: r.id,
        name: r.name,
        platform: r.platform,
        url: r.url,
        region: r.region || "",
        runtime: r.runtime || "bun",
        buffered: !!r.buffered,
        enabled: r.enabled !== false,
        status: r.status || "untested",
        latency: r.latency,
        lastError: r.lastError || "",
        lastEgress: info.egress || r.lastEgress || "",
        lastInstance: info.instance || r.lastInstance || "",
        spentCount: info.spent,
        spentIps: info.spentIps,
        cooldownUntil: r.cooldownUntil || 0,
        exhaustedUntil: r.exhaustedUntil || 0,
        stats: {
          ok: Number(r.stats?.ok || 0),
          refused: Number(r.stats?.refused || 0),
          limited: Number(r.stats?.limited || 0),
          redirected: Number(r.stats?.redirected || 0),
          failed: Number(r.stats?.failed || 0),
        },
        stats7d: s7,
        stats30d: s30,
      }
    }),
    events: recentEvents.slice(0, 30),
  }
}

export function toLocalGatewayUrl(localOrigin, upstreamUrl) {
  const u = new URL(upstreamUrl)
  const scheme = u.protocol.replace(":", "")
  const base = `${localOrigin.replace(/\/$/, "")}/app/relay-gateway/${scheme}/${u.host}${u.pathname}`.replace(/\/$/, "")
  return `${base}${u.search}${u.hash}`
}

function parseConfigJsonc(raw) {
  const errors = []
  const value = parseJsonc(raw, errors, { allowTrailingComma: true, disallowComments: false })
  if (errors.length > 0) throw new Error("invalid JSONC config")
  return value
}

export function syncEngineProviderRouting(configPath, localOrigin) {
  try {
    let raw = "{\n}\n"
    try {
      raw = fs.readFileSync(configPath, "utf8")
    } catch {}
    let parsed = {}
    try {
      parsed = parseConfigJsonc(raw) ?? {}
    } catch {}

    const formattingOptions = { tabSize: 2, insertSpaces: true }
    const hasActiveRelays = isRelayRoutingActive()
    const managedProviders = new Set([
      ...Object.keys(DEFAULT_PROVIDER_URLS),
      ...Object.keys(state.originalUrls || {}),
      ...(state.providers || []),
    ])

    let next = raw
    for (const pid of managedProviders) {
      const currentUrl = parsed?.providers?.[pid]?.settings?.baseURL
      if (
        typeof currentUrl === "string" &&
        currentUrl.startsWith("https://") &&
        !currentUrl.includes("127.0.0.1") &&
        !currentUrl.includes("localhost")
      ) {
        state.originalUrls[pid] = currentUrl
      }

      const shouldRoute = hasActiveRelays && state.providers.includes(pid)
      const origUrl = state.originalUrls[pid] || DEFAULT_PROVIDER_URLS[pid]

      if (shouldRoute && origUrl) {
        const gwUrl = toLocalGatewayUrl(localOrigin, origUrl)
        const edits = modify(next, ["providers", pid, "settings", "baseURL"], gwUrl, { formattingOptions })
        next = applyEdits(next, edits)
      } else if (typeof currentUrl === "string" && currentUrl.includes("/app/relay-gateway/")) {
        if (pid === "opencode") {
          const edits = modify(next, ["providers", pid, "settings", "baseURL"], undefined, { formattingOptions })
          next = applyEdits(next, edits)
          try {
            const pObj = parseConfigJsonc(next)
            if (pObj?.providers?.[pid]?.settings && Object.keys(pObj.providers[pid].settings).length === 0) {
              next = applyEdits(next, modify(next, ["providers", pid, "settings"], undefined, { formattingOptions }))
            }
            const pObj2 = parseConfigJsonc(next)
            if (pObj2?.providers?.[pid] && Object.keys(pObj2.providers[pid]).length === 0) {
              next = applyEdits(next, modify(next, ["providers", pid], undefined, { formattingOptions }))
            }
          } catch {}
        } else if (origUrl) {
          const edits = modify(next, ["providers", pid, "settings", "baseURL"], origUrl, { formattingOptions })
          next = applyEdits(next, edits)
        }
      }
    }

    if (next !== raw) {
      fs.mkdirSync(path.dirname(configPath), { recursive: true })
      const tmp = `${configPath}.tmp-${process.pid}-${Date.now()}`
      fs.writeFileSync(tmp, next, "utf8")
      fs.renameSync(tmp, configPath)
    }
    saveState()
  } catch (e) {
    console.error("[relay] Failed to sync engine settings:", e?.message || e)
  }
}
