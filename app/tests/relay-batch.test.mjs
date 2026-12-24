// Batch relay deletion: one call removes several relays through the same path
// as the single delete (the platform copy goes first, and a relay whose
// provider refuses stays listed). The relay store is a temp file and the
// provider API is a fake fetch, so this test touches neither the real relay
// list nor a real cloud account.
//
// Run: node tests/relay-batch.test.mjs

import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const store = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ock-relays-")), "relays.json")
process.env.OPENCODE_CHAT_RELAY_STORE = store

const VERCEL_TOKEN = "token-vercel-0001"
const NETLIFY_TOKEN = "token-netlify-0001"
const relay = (id, extra) => ({
  id,
  name: id,
  platform: "vercel",
  url: `https://${id}.example`,
  enabled: true,
  projectName: id,
  ...extra,
})

const seed = () =>
  fs.writeFileSync(
    store,
    JSON.stringify({
      settingsRevision: 2,
      enabled: true,
      activeId: "relay-b",
      rotate: false,
      exhaustedFailover: true,
      allowDirect: true,
      relayRotations: 4,
      providers: ["opencode"],
      originalUrls: { opencode: "https://opencode.ai/inference/openai/v1" },
      savedTokens: { vercel: VERCEL_TOKEN, netlify: NETLIFY_TOKEN, railway: "" },
      savedAccount: "",
      relays: [
        relay("relay-a", { teamId: "team_1" }),
        relay("relay-b"),
        relay("relay-c", { projectName: "refuse-me" }),
        relay("relay-d", { platform: "netlify", siteId: "site-d" }),
        relay("relay-e"),
      ],
    }),
  )
seed()

// The provider APIs are replaced by a recorder. Anything that is not a
// provider call still goes out as usual.
const PROVIDER_HOSTS = ["api.vercel.com", "api.netlify.com", "backboard.railway.com"]
const realFetch = globalThis.fetch
const calls = []
let providerRefuses = true
globalThis.fetch = async (url, init = {}) => {
  const target = String(url)
  const host = new URL(target).host
  if (!PROVIDER_HOSTS.includes(host)) return realFetch(url, init)
  calls.push({ host, method: String(init.method || "GET"), target, auth: init.headers?.authorization ?? "" })
  if (providerRefuses && target.includes("/projects/refuse-me")) {
    return new Response(JSON.stringify({ error: { code: "forbidden", message: "team access revoked" } }), {
      status: 403,
      headers: { "content-type": "application/json" },
    })
  }
  return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
}

const manager = await import("../server/relay-manager.mjs")
const { deleteRelaysById, getPublicState } = manager

const storedIds = () => JSON.parse(fs.readFileSync(store, "utf8")).relays.map((r) => r.id)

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

await test("each selected relay is deleted on its platform, once, and removed from the list", async () => {
  calls.length = 0
  const before = calls.length
  const result = await deleteRelaysById(["relay-a", "relay-a", " ", "ghost"], "en")
  assert.deepEqual(
    result.deleted.map((r) => `${r.id}:${r.platform}:${r.removed}`),
    ["relay-a:vercel:true"],
    "a duplicate id is deleted once",
  )
  assert.equal(result.failed.length, 1, "an unknown id is reported, not ignored")
  assert.equal(result.failed[0].id, "ghost")
  assert.match(result.failed[0].error, /not found/i)
  assert.equal(calls.length - before, 1, "exactly one provider call for one relay")
  const call = calls[0]
  assert.equal(call.method, "DELETE")
  assert.equal(call.host, "api.vercel.com")
  assert.equal(call.target, "https://api.vercel.com/v9/projects/relay-a?teamId=team_1")
  assert.equal(call.auth, `Bearer ${VERCEL_TOKEN}`)
  assert.deepEqual(storedIds(), ["relay-b", "relay-c", "relay-d", "relay-e"])
  assert.equal(getPublicState().activeId, "relay-b", "an untouched primary relay stays primary")
  assert.equal(getPublicState().enabled, true)
})

await test("a provider refusal keeps that relay, does not stop the others, and is reported in Persian", async () => {
  calls.length = 0
  const result = await deleteRelaysById(["relay-b", "relay-c", "relay-d"], "fa")
  assert.deepEqual(
    result.deleted.map((r) => `${r.id}:${r.platform}:${r.removed}`),
    ["relay-b:vercel:true", "relay-d:netlify:true"],
  )
  assert.equal(result.failed.length, 1)
  assert.equal(result.failed[0].id, "relay-c")
  assert.equal(result.failed[0].name, "relay-c")
  assert.match(result.failed[0].error, /HTTP 403/)
  assert.match(result.failed[0].error, /[\u0600-\u06FF]/, "the refusal message follows the panel language")
  assert.ok(result.failed[0].error.includes("team access revoked"), "the provider's reason is kept")
  assert.ok(!result.failed[0].error.includes(VERCEL_TOKEN), "the token never appears in an error")
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.host}${new URL(c.target).pathname}`),
    [
      "DELETE api.vercel.com/v9/projects/relay-b",
      "DELETE api.vercel.com/v9/projects/refuse-me",
      "DELETE api.netlify.com/api/v1/sites/site-d",
    ],
    "every selected relay got its own provider delete, in order",
  )
  assert.deepEqual(storedIds(), ["relay-c", "relay-e"], "the refused relay is still listed")
  assert.equal(getPublicState().activeId, "relay-c", "the primary relay moves to a relay that still exists")
})

await test("deleting every relay turns relay routing off", async () => {
  providerRefuses = false
  calls.length = 0
  const result = await deleteRelaysById(["relay-c", "relay-e"])
  assert.equal(result.deleted.length, 2)
  assert.equal(result.failed.length, 0)
  assert.equal(calls.length, 2)
  assert.deepEqual(storedIds(), [])
  const state = getPublicState()
  assert.equal(state.enabled, false, "routing is switched off when no relay is left")
  assert.equal(state.activeId, "")
  assert.equal(state.active, false)
})

await test("an empty or malformed id list changes nothing", async () => {
  calls.length = 0
  for (const ids of [[], null, undefined, "relay-a", [null, 42]]) {
    const result = await deleteRelaysById(ids)
    assert.deepEqual(result.deleted, [])
    assert.deepEqual(result.failed, [])
  }
  assert.equal(calls.length, 0, "no provider call without ids")
  assert.deepEqual(storedIds(), [])
})

await test("the HTTP route keeps non-string entries out of the delete list", async () => {
  // The route hands body.ids over unchanged, so the function itself must not
  // turn a number into a relay id.
  const result = await deleteRelaysById([null, 42, {}, true])
  assert.deepEqual(result, { deleted: [], failed: [] })
})

await test("a relay without a saved token is removed from the list and the skip is reported", async () => {
  seed()
  fs.writeFileSync(
    store,
    JSON.stringify({ ...JSON.parse(fs.readFileSync(store, "utf8")), savedTokens: { vercel: "", netlify: "", railway: "" } }),
  )
  // A fresh module instance reads the re-seeded store.
  const fresh = await import(`../server/relay-manager.mjs?fresh=${Date.now()}`)
  calls.length = 0
  const result = await fresh.deleteRelaysById(["relay-b", "relay-d"])
  assert.equal(calls.length, 0, "without a token nothing can be deleted on the platform")
  assert.deepEqual(
    result.deleted.map((r) => `${r.id}:${r.removed}`),
    ["relay-b:false", "relay-d:false"],
  )
  assert.match(result.deleted[0].skipped, /no token was kept/)
  assert.equal(result.failed.length, 0)
  assert.deepEqual((await fresh.getPublicState()).relays.map((r) => r.id), ["relay-a", "relay-c", "relay-e"])
})

const failed = process.exitCode === 1
console.log(`\n${passed} passed${failed ? ", FAILED" : ""}`)
fs.rmSync(path.dirname(store), { recursive: true, force: true })
if (failed) process.exit(1)
