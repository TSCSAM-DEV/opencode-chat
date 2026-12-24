// The relay Test button: after checking that a relay can be reached, the test
// sends one real model completion through that relay and reports the answer.
// A relay that still serves the model list while the model is rate limited
// must not pass as healthy.
//
// The relay store is a temp file and every network call goes to a fake fetch,
// so nothing here touches the real relay list, a real relay or a real model.
//
// Run: node tests/relay-test.test.mjs

import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"

const store = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ock-relaytest-")), "relays.json")
process.env.OPENCODE_CHAT_RELAY_STORE = store

const future = Date.now() + 30 * 60 * 1000
fs.writeFileSync(
  store,
  JSON.stringify({
    settingsRevision: 2,
    enabled: true,
    activeId: "",
    rotate: false,
    exhaustedFailover: true,
    allowDirect: true,
    relayRotations: 4,
    providers: ["opencode"],
    originalUrls: { opencode: "https://opencode.ai/inference/openai/v1" },
    savedTokens: { vercel: "", netlify: "", railway: "" },
    relays: [
      { id: "fn-limited", name: "fn-limited", platform: "vercel", url: "https://fn-limited.example", token: "access-fn-limited", enabled: true, exhaustedUntil: future, status: "exhausted" },
      { id: "fn-works", name: "fn-works", platform: "vercel", url: "https://fn-works.example", token: "access-fn-works", enabled: true, exhaustedUntil: future, status: "exhausted" },
      { id: "fn-down", name: "fn-down", platform: "vercel", url: "https://fn-down.example", token: "access-fn-down", enabled: true },
      { id: "fn-broken", name: "fn-broken", platform: "vercel", url: "https://fn-broken.example", token: "access-fn-broken", enabled: true },
    ],
  }),
)

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const completion = (model, content) => ({ model, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] })
const LIMIT_BODY = { type: "error", error: { type: "FreeUsageLimitError", message: "Free usage limit reached" } }

// Everything the test does goes through here; only these hosts exist.
const realFetch = globalThis.fetch
const calls = []
globalThis.fetch = async (url, init = {}) => {
  const target = String(url)
  const host = new URL(target).host
  // The relay request carries a Headers instance; the ping a plain object.
  const raw = init.headers
  const headers = raw && typeof raw.get === "function" ? Object.fromEntries(raw.entries()) : { ...(raw || {}) }
  const call = { host, path: new URL(target).pathname, method: String(init.method || "GET"), headers, body: init.body ? String(init.body) : "" }
  calls.push(call)
  if (host === "fn-limited.example") {
    if (headers["x-relay-control"] === "ping") return json(200, { egress: "203.0.113.5", runtime: "bun 1.1.0" })
    if (call.method === "POST") return json(429, LIMIT_BODY)
  }
  if (host === "fn-works.example") {
    if (headers["x-relay-control"] === "ping") return json(200, { egress: "203.0.113.6", runtime: "bun 1.1.0" })
    if (call.method === "POST") return json(200, completion("deepseek-v4.1-flash-free", "ok"))
  }
  if (host === "fn-down.example") throw new TypeError("fetch failed")
  if (host === "fn-broken.example") {
    if (headers["x-relay-control"] === "ping") return json(200, { egress: "203.0.113.8", runtime: "bun 1.1.0" })
    if (call.method === "POST") return json(502, { error: { message: "upstream exploded" } })
  }
  // Any other destination would be a real network call: refuse it.
  throw new Error(`unexpected request in test: ${call.method} ${target}`)
}

const { testRelayById, getPublicState } = await import("../server/relay-manager.mjs")
const MODEL = { model: "deepseek-v4.1-flash-free", apiKey: "public" }
const inferenceCalls = () => calls.filter((c) => c.method === "POST")
const entry = (id) => getPublicState().relays.find((r) => r.id === id)

let passed = 0
const test = async (name, fn) => {
  try {
    await fn()
    passed += 1
    console.log(`ok ${passed} - ${name}`)
  } catch (err) {
    console.error(`not ok - ${name}`)
    console.error(err)
    process.exitCode = 1
  }
}

await test("a reachable relay whose model call is rate limited fails the test and keeps its limit", async () => {
  calls.length = 0
  const result = await testRelayById("fn-limited", "fa", MODEL)
  const probe = inferenceCalls()
  assert.equal(probe.length, 1, "exactly one model call through the relay")
  assert.equal(probe[0].host, "fn-limited.example")
  assert.equal(probe[0].headers["x-relay-target"], "https://opencode.ai")
  assert.equal(probe[0].headers["x-relay-path"], "/inference/openai/v1/chat/completions")
  assert.equal(probe[0].headers.authorization, "Bearer public")
  assert.deepEqual(JSON.parse(probe[0].body).messages, [{ role: "user", content: "Reply with the single word: ok" }])
  assert.equal(JSON.parse(probe[0].body).model, "deepseek-v4.1-flash-free")
  assert.equal(result.ok, false, "a limited relay is not healthy")
  assert.equal(result.inference.status, 429)
  assert.match(result.inference.error, /Free usage limit reached/)
  assert.ok(result.error, "the failure carries a reason for the panel")
  assert.equal(result.egress, "203.0.113.5", "the egress address is still reported")
  assert.equal(entry("fn-limited").status, "HTTP 429")
  assert.match(entry("fn-limited").lastError, /[\u0600-\u06FF]/, "the reason follows the panel language")
  assert.match(entry("fn-limited").lastError, /HTTP 429/)
  assert.equal(entry("fn-limited").exhaustedUntil, future, "a reachable model list no longer clears the limit")
})

await test("a relay that answers the model call passes, reports the reply and clears its limit", async () => {
  calls.length = 0
  const result = await testRelayById("fn-works", "en", MODEL)
  assert.equal(result.ok, true)
  assert.equal(result.inference.ok, true)
  assert.equal(result.inference.reply, "ok")
  assert.equal(result.inference.model, "deepseek-v4.1-flash-free")
  assert.ok(result.inference.ms >= 0)
  assert.equal(result.error, undefined)
  assert.equal(entry("fn-works").status, "healthy")
  assert.equal(entry("fn-works").exhaustedUntil, 0, "a real answer clears the limit")
})

await test("an unreachable relay is reported without any model call", async () => {
  calls.length = 0
  await assert.rejects(testRelayById("fn-down", "en", MODEL), /Cannot reach the relay: .*fetch failed/)
  assert.equal(inferenceCalls().length, 0)
  assert.equal(entry("fn-down").status, "unreachable", "a relay that cannot be pinged is not shown healthy")
})

await test("without a model the test only checks reachability (previous behaviour)", async () => {
  calls.length = 0
  const result = await testRelayById("fn-limited", "en")
  assert.equal(result.ok, true)
  assert.equal(result.inference, null)
  assert.equal(inferenceCalls().length, 0, "no model call without a model")
})

await test("a relay carries the model call with its own target headers and access key", async () => {
  calls.length = 0
  const result = await testRelayById("fn-works", "en", MODEL)
  const probe = inferenceCalls()
  assert.equal(probe.length, 1)
  assert.equal(probe[0].host, "fn-works.example", "the request goes to the relay itself")
  assert.equal(probe[0].headers["x-relay-key"], "access-fn-works")
  assert.equal(result.ok, true)
  assert.equal(result.inference.reply, "ok")
  assert.equal(result.egress, "203.0.113.6")
  assert.equal(entry("fn-works").status, "healthy")
})

await test("a relay whose model call fails upstream fails the test with the upstream reason", async () => {
  calls.length = 0
  const result = await testRelayById("fn-broken", "en", MODEL)
  assert.equal(result.ok, false)
  assert.equal(result.inference.status, 502)
  assert.match(result.inference.error, /upstream exploded/)
  assert.match(result.error, /HTTP 502.*upstream exploded/)
  assert.equal(entry("fn-broken").status, "HTTP 502")
  assert.ok(!JSON.stringify(result).includes("access-fn-broken"), "the relay access key never appears in the result")
})

await test("the test sends the active session's reasoning effort, like a real chat message", async () => {
  calls.length = 0
  const result = await testRelayById("fn-works", "en", { ...MODEL, reasoningEffort: "max" })
  assert.equal(result.ok, true)
  const probe = inferenceCalls()
  assert.equal(probe.length, 1)
  assert.equal(JSON.parse(probe[0].body).reasoning_effort, "max")
})

await test("entries of a removed platform are dropped when the store is loaded", async () => {
  // The manager reads its store once, at import. A store holding removed and
  // living platforms side by side is loaded through a second process, so the
  // first import in this file is not disturbed.
  const legacy = fs.mkdtempSync(path.join(os.tmpdir(), "ock-relaylegacy-"))
  const legacyStore = path.join(legacy, "relays.json")
  const write = (relays) => fs.writeFileSync(legacyStore, JSON.stringify({ settingsRevision: 2, enabled: true, relays }))
  const load = () =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [
        "--input-type=module",
        "-e",
        [
          "const m = await import(process.argv[1])",
          "process.stdout.write(JSON.stringify(m.getPublicState().relays.map((r) => r.id + ':' + r.platform)))",
        ].join(";"),
        path.join(process.cwd(), "server", "relay-manager.mjs"),
      ], { env: { ...process.env, OPENCODE_CHAT_RELAY_STORE: legacyStore } })
      let out = ""
      child.stdout.on("data", (d) => (out += d))
      child.on("error", reject)
      child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`loader exited ${code}: ${out}`))))
    })

  write([
    { id: "old-rewrite", platform: "vercel-rewrite", url: "https://old-rewrite.example", enabled: true },
    { id: "old-rewrite-test", platform: "vercel-rewrite-test", url: "https://old-rewrite-test.example", enabled: true },
    { id: "old-cloudflare", platform: "cloudflare", url: "https://old-cloudflare.example", enabled: true },
    { id: "still-here", platform: "vercel", url: "https://still-here.example", token: "access-still-here", enabled: true },
  ])
  const ids = JSON.parse(await load())
  assert.deepEqual(ids, ["still-here:vercel"], "only relays on a platform that still exists are kept")

  write([{ id: "gone", platform: "vercel-rewrite", url: "https://gone.example", enabled: true }])
  const none = JSON.parse(await load())
  assert.deepEqual(none, [], "a rewrite-only store loads empty instead of keeping a dead route")
  fs.rmSync(legacy, { recursive: true, force: true })
})

const failed = process.exitCode === 1
console.log(`\n${passed} passed${failed ? ", FAILED" : ""}`)
fs.rmSync(path.dirname(store), { recursive: true, force: true })
if (failed) process.exit(1)
