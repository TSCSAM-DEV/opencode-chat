// The relay Test button must judge a relay the way a chat request uses it.
//
// A relay is a function: the test wakes a fresh instance, and the provider's
// free tier limits by exit address. So one cold attempt could answer 429 while
// chat, which on a 429 moves to another instance and tries again, served the
// same relay fine a moment later. The test used to stop at that first 429 and
// show a working relay as broken.
//
// The relay store is a temp file and the provider is a script, so nothing here
// touches the real relay list, a real relay or a real model.
//
// Run: node tests/relay-test-rotation.test.mjs

import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const store = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ock-relayrot-")), "relays.json")
process.env.OPENCODE_CHAT_RELAY_STORE = store

const LIMIT_BODY = { type: "error", error: { type: "FreeUsageLimitError", message: "Free usage limit reached" } }
const answer = (content = "ok") => ({ model: "deepseek-v4.1-flash-free", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] })
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })

const CASES = 23
// One relay per case, all present from the start: the module reads the store
// once, and the used-up address book is kept in the module keyed by relay id,
// so a fresh relay is the only way to keep one case from limiting the next.
const seed = () =>
  fs.writeFileSync(
    store,
    JSON.stringify({
      settingsRevision: 2,
      enabled: true,
      activeId: "r-fn-1",
      rotate: false,
      exhaustedFailover: true,
      allowDirect: true,
      relayRotations: 4,
      providers: ["opencode"],
      originalUrls: { opencode: "https://opencode.ai/inference/openai/v1" },
      savedTokens: { vercel: "", netlify: "", railway: "" },
      savedAccount: "",
      relays: Array.from({ length: CASES }, (_, i) => ({ id: `r-fn-${i + 1}`, name: `r-fn-${i + 1}`, platform: "vercel", url: "https://fn.example", token: "access-fn", enabled: true, region: "fra1" })),
    }),
  )
seed()

// A scripted function relay. `instances` lists, per instance, what a model call
// through it answers. `recycle` moves to the next instance; when the list runs
// out the last one repeats (a region has a limited address pool).
const world = { instances: [], index: 0, modelCalls: 0, forwardHeaders: [], avoidSeen: [], pingIp: "", modelDelayMs: 0, onModelCall: null, storeWrites: 0 }
const realFetch = globalThis.fetch
// Count how often the relay test writes the store while it runs.
const realWriteFileSync = fs.writeFileSync
fs.writeFileSync = (file, data, ...rest) => {
  if (String(file).includes("relays.json")) world.storeWrites += 1
  return realWriteFileSync(file, data, ...rest)
}
globalThis.fetch = async (url, init = {}) => {
  const target = String(url)
  if (target !== "https://fn.example") throw new Error(`unexpected request in test: ${init.method || "GET"} ${target}`)
  const raw = init.headers
  const headers = raw && typeof raw.get === "function" ? Object.fromEntries(raw.entries()) : { ...(raw || {}) }
  if (headers["x-relay-control"] === "ping") {
    const inst = world.instances[world.index]
    // The first ping of a test and the model call after it can be served by two
    // different instances of the function, each sending from its own address:
    // `pingIp` is what that one first ping reports. A rotation's own pings
    // report the real address of the instance they reached.
    const egress = world.pingIp && !world.pingSeen ? (world.pingSeen = true, world.pingIp) : inst.ip
    return json(200, { instance: inst.id, egress, runtime: "bun 1.3.14" }, { "x-relay-runtime": "bun 1.3.14" })
  }
  if (headers["x-relay-control"] === "recycle") {
    world.index = Math.min(world.instances.length - 1, world.index + 1)
    return json(200, { instance: world.instances[world.index].id, egress: world.instances[world.index].ip, runtime: "bun 1.3.14", control: "recycle" })
  }
  // A model call.
  world.modelCalls += 1
  world.forwardHeaders.push(headers)
  if (world.onModelCall) await world.onModelCall()
  if (world.modelDelayMs) await new Promise((r) => setTimeout(r, world.modelDelayMs))
  if (headers["x-relay-avoid"]) world.avoidSeen.push(headers["x-relay-avoid"])
  const inst = world.instances[world.index]
  if (headers["x-relay-avoid"]?.split(",").includes(inst.ip)) {
    return json(409, { error: "The address of this instance is used up", egress: inst.ip }, { "x-relay-rotate": "1", "x-relay-instance": inst.id, "x-relay-egress": inst.ip, "x-relay-runtime": "bun 1.3.14" })
  }
  const reply = inst.reply
  const extra = { "x-relay-runtime": "bun 1.3.14", "x-relay-instance": inst.id, "x-relay-egress": inst.ip }
  if (reply === "ok") return json(200, answer(), extra)
  if (reply === "429") return json(429, LIMIT_BODY, extra)
  if (reply === "502") return json(502, { error: { message: "upstream exploded" } }, extra)
  if (reply === "401relay") return json(401, { error: "Unauthorized relay request" })
  if (reply === "drop") throw new TypeError("fetch failed")
  throw new Error(`unknown reply ${reply}`)
}
const instance = (id, ip, reply) => ({ id, ip, reply })

const { testRelayById, getPublicState, forwardViaRelays } = await import("../server/relay-manager.mjs")
const MODEL = { model: "deepseek-v4.1-flash-free", apiKey: "public" }
let caseNo = 0
let RELAY = "r-fn-1"
const entry = () => getPublicState().relays.find((r) => r.id === RELAY)
const reset = (instances) => {
  caseNo += 1
  RELAY = `r-fn-${caseNo}`
  Object.assign(world, { instances, index: 0, modelCalls: 0, forwardHeaders: [], avoidSeen: [], pingIp: "", modelDelayMs: 0, onModelCall: null, storeWrites: 0, pingSeen: false })
}
const run = () => testRelayById(RELAY, "en", MODEL)

let passed = 0
let failed = 0
const test = async (name, fn) => {
  try {
    await fn()
    passed += 1
    console.log(`ok ${passed} - ${name}`)
  } catch (e) {
    failed += 1
    console.log(`NOT OK ${passed + failed} - ${name}\n     ${String(e?.message ?? e).split("\n").slice(0, 6).join("\n     ")}`)
    process.exitCode = 1
  }
}

await test("a relay whose first instance is limited but whose next one answers passes, like chat", async () => {
  reset([instance("i1", "203.0.113.1", "429"), instance("i2", "203.0.113.2", "ok")])
  const res = await run()
  assert.equal(res.ok, true, `the test said not ok: ${JSON.stringify(res.inference)}`)
  assert.equal(res.inference.attempts, 2)
  assert.equal(res.inference.rotated, true)
  assert.equal(res.inference.reply, "ok")
  assert.equal(entry().status, "healthy")
  assert.equal(world.modelCalls, 2)
})

await test("the answer says which address actually served the request", async () => {
  reset([instance("i1", "203.0.113.1", "429"), instance("i2", "203.0.113.2", "ok")])
  const res = await run()
  assert.equal(res.egress, "203.0.113.2")
  assert.equal(entry().lastEgress, "203.0.113.2")
})

await test("a 429 is measured again on a fresh instance, without inheriting the chat path's avoid list", async () => {
  reset([instance("i1", "203.0.113.1", "429"), instance("i2", "203.0.113.2", "ok")])
  await run()
  assert.deepEqual(world.avoidSeen, [], "the test must measure the relay, not chat's memory of it")
})

await test("a fresh instance answers even when chat had learned the old address was used up", async () => {
  // The old test inherited chat's avoid list, so the relay answered 409 rotate
  // before the provider was called. The test now sends no avoid list: it asks
  // the relay for a real answer and accepts it.
  reset([instance("j1", "203.0.113.1", "429"), instance("j2", "203.0.113.9", "ok")])
  const limited = await run()
  assert.equal(limited.ok, true, `after one rotation the test said not ok: ${JSON.stringify(limited.inference)}`)
  assert.equal(limited.egress, "203.0.113.9")
  assert.deepEqual(world.avoidSeen, [])
})

await test("a fresh instance on the same address is tried again, because the test does not pre-judge addresses", async () => {
  reset([instance("i1", "203.0.113.1", "429"), instance("i2", "203.0.113.1", "ok")])
  const res = await run()
  assert.equal(res.ok, true, "the second instance answered, so the relay is healthy")
  assert.equal(res.inference.attempts, 2)
  assert.deepEqual(world.avoidSeen, [])
})

await test("a relay limited on every instance fails with 429 and says how many instances were tried", async () => {
  reset([instance("i1", "203.0.113.1", "429"), instance("i2", "203.0.113.2", "429"), instance("i3", "203.0.113.3", "429"), instance("i4", "203.0.113.4", "429"), instance("i5", "203.0.113.5", "429"), instance("i6", "203.0.113.6", "429")])
  const res = await run()
  assert.equal(res.ok, false)
  assert.equal(res.inference.status, 429)
  assert.equal(res.inference.attempts, 5, "one attempt plus the configured 4 rotations")
  assert.equal(world.modelCalls, 5)
  assert.equal(entry().status, "HTTP 429")
  assert.match(entry().lastError, /5 attempts/)
})

await test("an upstream failure that is not a rate limit is reported at once with the provider's reason, without rotating", async () => {
  reset([instance("i1", "203.0.113.1", "502"), instance("i2", "203.0.113.2", "ok")])
  const res = await run()
  assert.equal(res.ok, false)
  assert.equal(res.inference.status, 502)
  assert.equal(res.inference.attempts, 1)
  assert.equal(world.modelCalls, 1)
  assert.match(entry().lastError, /upstream exploded/)
})

await test("a model call that times out is not reported as an unreachable relay", async () => {
  reset([instance("i1", "203.0.113.1", "drop")])
  const res = await run()
  assert.equal(res.ok, false)
  assert.equal(res.inference.status, 0)
  assert.notEqual(entry().status, "unreachable")
  assert.match(entry().lastError, /no HTTP status/)
})

await test("the test does not park the relay: only the chat path decides that", async () => {
  reset([instance("i1", "203.0.113.1", "429"), instance("i2", "203.0.113.2", "429")])
  const before = entry().exhaustedUntil || 0
  await run()
  assert.equal(entry().exhaustedUntil || 0, before, "the test must not set a cooldown")
  assert.equal(entry().enabled, true)
})

await test("the test measures real answers without using or writing chat's used-up book", async () => {
  reset([instance("i1", "203.0.113.1", "429"), instance("i2", "203.0.113.2", "ok")])
  const res = await run()
  assert.deepEqual(world.avoidSeen, [], "the test must not inherit the chat path's used-up list")
  assert.equal(res.ok, true, "the fresh instance really answered, so the relay is healthy")
  assert.equal(entry().spentCount, 0, "a test does not write into the chat path's used-up book")
  assert.deepEqual(entry().spentIps, [])
})

await test("an address that answers is never marked as used up", async () => {
  reset([instance("i1", "203.0.113.1", "ok")])
  await run()
  assert.equal(entry().spentCount, 0)
})

await test("the test leaves the primary route alone", async () => {
  reset([instance("i1", "203.0.113.1", "429"), instance("i2", "203.0.113.2", "ok")])
  await run()
  assert.equal(getPublicState().activeId, "r-fn-1")
})

await test("the test does not count as chat traffic in the statistics", async () => {
  reset([instance("i1", "203.0.113.1", "429"), instance("i2", "203.0.113.2", "ok")])
  await run()
  const st = entry().stats || {}
  assert.equal((st.ok || 0) + (st.refused || 0) + (st.limited || 0) + (st.redirected || 0) + (st.failed || 0), 0)
})

await test("a relay whose token is refused is reported as a relay error, not as a provider limit", async () => {
  reset([instance("i1", "203.0.113.1", "401relay")])
  const res = await run()
  assert.equal(res.ok, false)
  assert.equal(res.inference.status, 401)
  assert.equal(res.inference.attempts, 1)
})

await test("the request the test sends names the client, as the engine's own requests do", async () => {
  reset([instance("i1", "203.0.113.1", "ok")])
  await run()
  const h = world.forwardHeaders[0]
  assert.equal(h["x-opencode-client"], "opencode-chat")
  assert.ok(h["user-agent"])
  assert.equal(h["x-relay-target"], "https://opencode.ai")
  assert.equal(h["x-relay-path"], "/inference/openai/v1/chat/completions")
  assert.equal(h["x-relay-key"], "access-fn")
})

await test("a relay reads 'testing', never healthy, between its ping and the model's answer", async () => {
  // What the user saw: every relay first turns Ready, then 429. The ping used
  // to set "healthy" and save it before the model call even started.
  reset([instance("i1", "203.0.113.1", "429")])
  world.modelDelayMs = 150
  const seen = []
  world.onModelCall = () => {
    seen.push({ status: entry().status, onDisk: JSON.parse(fs.readFileSync(store, "utf8")).relays.find((r) => r.id === RELAY)?.status })
  }
  await run()
  assert.deepEqual(seen, [{ status: "testing", onDisk: "testing" }], `while the model call was running: ${JSON.stringify(seen)}`)
  assert.equal(entry().status, "HTTP 429")
})

await test("a relay that was healthy before does not stay healthy while a new test runs", async () => {
  reset([instance("i1", "203.0.113.1", "ok")])
  await run()
  assert.equal(entry().status, "healthy")
  // Now the address gets limited and the user tests again.
  world.instances = [instance("i2", "203.0.113.2", "429"), instance("i3", "203.0.113.3", "429")]
  world.index = 0
  world.modelDelayMs = 100
  const seen = []
  world.onModelCall = () => seen.push(entry().status)
  await run()
  assert.deepEqual(seen, ["testing", "testing"], `while the new test ran the relay read: ${JSON.stringify(seen)}`)
  assert.equal(entry().status, "HTTP 429")
})

await test("only the final result of a test is written to the store", async () => {
  reset([instance("i1", "203.0.113.1", "429"), instance("i2", "203.0.113.2", "ok")])
  await run()
  // Once for "testing", once for the result; never one per rotation.
  assert.equal(world.storeWrites, 2, `the store was written ${world.storeWrites} times`)
  assert.equal(entry().status, "healthy")
})

await test("while a test runs the relay is not shown with a half-finished address, and ends with the one the model used", async () => {
  // What the user saw: Ready with one address, then the address changes and the
  // relay turns 429. The ping's address and the address of each rotation were
  // written onto the relay while the test was still running.
  reset([instance("i1", "203.0.113.1", "429"), instance("i2", "203.0.113.2", "429"), instance("i3", "203.0.113.3", "ok")])
  world.pingIp = "203.0.113.1"
  world.modelDelayMs = 120
  const seen = []
  world.onModelCall = () => seen.push(entry().lastEgress)
  const res = await run()
  assert.equal(world.modelCalls, 3, `the scripted relay saw ${world.modelCalls} model calls`)
  assert.deepEqual(seen, ["", "", ""], `addresses written onto the relay mid-test: ${JSON.stringify(seen)}`)
  assert.equal(res.ok, true)
  assert.equal(res.egress, "203.0.113.3")
  assert.equal(entry().lastEgress, "203.0.113.3")
})

await test("429s until no fresh address is left is a limit with the provider's reason, never HTTP 409", async () => {
  // What the user's Cape Town relay did: four addresses answered 429, then the
  // relay had no fresh address and the old test left it as "HTTP 409".
  reset([instance("i1", "203.0.113.1", "429"), instance("i2", "203.0.113.2", "429")])
  const res = await run()
  assert.equal(res.ok, false)
  assert.equal(res.inference.status, 429, `reported ${res.inference.status}`)
  assert.equal(entry().status, "HTTP 429", entry().status)
  assert.match(entry().lastError, /rate limit/)
  assert.doesNotMatch(entry().lastError, /409/)
})

await test("a test never sends an avoid list, so a relay cannot answer 409 rotate before the real model call", async () => {
  reset([instance("i1", "203.0.113.1", "429"), instance("i2", "203.0.113.2", "429")])
  await run()
  assert.deepEqual(world.avoidSeen, [], "no test ever sends chat's used-up addresses")
  assert.equal(entry().status, "HTTP 429", entry().status)
  assert.match(entry().lastError, /rate limit/)
  assert.doesNotMatch(entry().lastError, /409/)
})

await test("a chat request that the caller cancels is not recorded against the relay", async () => {
  // Stop button, closed tab, client timeout: the panel cancels its own upstream
  // call, and that used to leave the relay as "unreachable: This operation was
  // aborted". A whole pool turned red after one abandoned long request.
  caseNo += 1
  const relayId = `r-fn-${caseNo}`
  const controller = new AbortController()
  const previous = globalThis.fetch
  let cancelled = false
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) !== "https://fn.example") return previous(url, init)
    if (new Headers(init.headers || {}).get("x-relay-control")) {
      return json(200, { instance: "c1", egress: "203.0.113.50", runtime: "bun 1.3.14" }, { "x-relay-runtime": "bun 1.3.14" })
    }
    // Hang like a slow provider until the caller gives up, then fail the way
    // fetch does when its signal fires.
    await new Promise((_, reject) => {
      init.signal?.addEventListener("abort", () => {
        cancelled = true
        reject(new DOMException("This operation was aborted", "AbortError"))
      })
      setTimeout(() => controller.abort(), 30)
    })
    throw new Error("never reached")
  }
  const call = forwardViaRelays(
    "https://opencode.ai/inference/openai/v1/chat/completions",
    "POST",
    { "content-type": "application/json", authorization: "Bearer public" },
    Buffer.from("{}"),
    "en",
    controller.signal,
  )
  // The old path never settled on a cancelled request: it went on to recycle the
  // relay and send again on a signal that was already aborted.
  const settled = await Promise.race([
    assert.rejects(call).then(
      () => "rejected",
      (e) => `assertion: ${String(e?.message ?? e).slice(0, 140)}`,
    ),
    new Promise((r) => setTimeout(() => r("hung: the cancelled request never settled"), 4000)),
  ])
  globalThis.fetch = previous
  assert.equal(settled, "rejected")
  assert.equal(cancelled, true, "the caller's cancel never reached the upstream call")
  const after = getPublicState().relays.find((r) => r.id === relayId)
  assert.notEqual(after.status, "unreachable", `status: ${after.status} / ${after.lastError}`)
  assert.doesNotMatch(after.lastError || "", /aborted/)
})

console.log(`\n${passed} passed${failed ? `, ${failed} failed` : ""}`)
