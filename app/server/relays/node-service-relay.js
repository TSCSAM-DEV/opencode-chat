import crypto from "node:crypto"
import http from "node:http"
import https from "node:https"
import { Readable } from "node:stream"

const BUN_CIPHERS =
  "TLS_AES_128_GCM_SHA256:TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305:ECDHE-ECDSA-AES128-SHA:ECDHE-RSA-AES128-SHA:ECDHE-ECDSA-AES256-SHA:ECDHE-RSA-AES256-SHA:AES128-GCM-SHA256:AES256-GCM-SHA384:AES128-SHA:AES256-SHA"

const RUNTIME = "node-bun-ciphers " + process.versions.node
const PORT = Number(process.env.PORT || 3000)
const INSTANCE = process.env.OPENCODE_CHAT_RELAY_INSTANCE || Math.random().toString(36).slice(2, 8)

const IDENTITY =
  /^(forwarded|x-forwarded-.*|x-real-ip|true-client-ip|client-ip|cf-.*|cdn-loop|x-vercel-.*|x-nf-.*|x-amzn-.*|x-middleware-subrequest|x-invocation-id|logs-url|via|x-envoy-.*|fly-.*|x-country|x-azure-.*|x-render-.*|x-railway-.*|x-zeabur-.*|x-leapcell-.*|x-relay-.*)$/i
const DROP = /^(host|connection|content-length|transfer-encoding)$/i

const ALLOWED = String(process.env.OPENCODE_CHAT_ALLOWED_HOSTS || "*")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean)

const hostAllowed = (h) =>
  !(/^[\d.]+$/.test(h) || h.includes(":") || h === "localhost" || /\.(localhost|local|internal|lan)$/.test(h)) &&
  ALLOWED.some((a) => a === "*" || a === h || (a.startsWith("*.") && h.endsWith(a.slice(1))))

const sameKey = (given, required) =>
  crypto.timingSafeEqual(
    crypto.createHash("sha256").update(String(given ?? "")).digest(),
    crypto.createHash("sha256").update(required).digest(),
  )

const send = (res, status, body, extra = {}) => {
  const buf = Buffer.from(JSON.stringify(body))
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(buf.length),
    "x-relay-runtime": RUNTIME,
    "x-relay-instance": INSTANCE,
    ...extra,
  })
  res.end(buf)
}

let egressCache
const egressIp = () =>
  (egressCache ||= fetch("https://opencode.ai/cdn-cgi/trace", { signal: AbortSignal.timeout(5000) })
    .then((r) => r.text())
    .then((t) => (t.match(/^ip=(.+)$/m) || [])[1] || "")
    .catch(() => {
      egressCache = undefined
      return ""
    }))

let inflight = 0
let recycling = false

const server = http.createServer(async (req, res) => {
  const required = process.env.OPENCODE_CHAT_RELAY_TOKEN
  if (!required) return send(res, 503, { error: "Set OPENCODE_CHAT_RELAY_TOKEN on the service" })
  if (!sameKey(req.headers["x-relay-key"], required)) return send(res, 401, { error: "Unauthorized relay request" })

  const control = String(req.headers["x-relay-control"] || "")
  if (control === "ping" || control === "hold" || control === "recycle") {
    if (control === "hold") {
      const ms = Math.min(Math.max(Number(req.headers["x-relay-hold"]) || 3000, 0), 10000)
      await new Promise((r) => setTimeout(r, ms))
    }
    const egress = await egressIp()
    if (control === "recycle") {
      recycling = true
      const exit = String(req.headers["x-relay-exit"] || "") === "1"
      if (exit) setTimeout(() => process.exit(1), 300)
    }
    return send(res, 200, { instance: INSTANCE, egress, runtime: RUNTIME, control }, egress ? { "x-relay-egress": egress } : {})
  }

  const target = String(req.headers["x-relay-target"] || "")
  const relayPath = String(req.headers["x-relay-path"] || "/")
  if (!target) return send(res, 400, { error: "Missing x-relay-target header" })
  let url
  try {
    const origin = new URL(target)
    if (origin.protocol !== "https:" || origin.username || origin.password) throw new Error()
    if (!relayPath.startsWith("/") || relayPath.startsWith("//")) throw new Error()
    if (!hostAllowed(origin.hostname.toLowerCase())) throw new Error()
    url = new URL(origin.origin + relayPath)
  } catch {
    return send(res, 403, { error: "Target is not in the HTTPS host allowlist" })
  }

  const egress = await egressIp()
  const avoid = String(req.headers["x-relay-avoid"] || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
  if (avoid.length && egress && avoid.includes(egress)) {
    return send(
      res,
      409,
      { error: "The address of this instance is used up", egress },
      { "x-relay-rotate": "1", "x-relay-egress": egress },
    )
  }

  const headers = {}
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue
    if (DROP.test(k) || IDENTITY.test(k)) continue
    headers[k] = v
  }

  inflight++
  const upstream = https.request(
    {
      host: url.hostname,
      port: url.port || 443,
      path: url.pathname + url.search,
      method: req.method,
      headers: { host: url.host, ...headers },
      ciphers: BUN_CIPHERS,
      agent: false,
    },
    (up) => {
      const out = {}
      for (const [k, v] of Object.entries(up.headers)) {
        if (DROP.test(k) || IDENTITY.test(k)) continue
        out[k] = Array.isArray(v) ? v.join(", ") : v
      }
      out["x-relay-runtime"] = RUNTIME
      out["x-relay-instance"] = INSTANCE
      if (egress) out["x-relay-egress"] = egress
      res.writeHead(up.statusCode || 502, out)
      up.pipe(res)
      up.on("error", () => res.destroy())
      res.on("close", () => up.destroy())
      res.on("finish", () => {
        inflight = Math.max(0, inflight - 1)
      })
    },
  )
  upstream.on("error", (e) => {
    inflight = Math.max(0, inflight - 1)
    if (!res.headersSent) send(res, 502, { error: String(e?.message || e) })
    else res.destroy()
  })
  req.pipe(upstream)
})

server.listen(PORT, "0.0.0.0", () => {
  console.log(`opencode-chat relay listening on ${PORT} (${RUNTIME})`)
})

const shutdown = () => {
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 8000)
}
process.on("SIGTERM", shutdown)
process.on("SIGINT", shutdown)

export { server, inflight, recycling }
