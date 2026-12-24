// The region a Vercel relay is deployed to must be one of Vercel's own regions.
// Vercel refuses any other code with "Invalid region selector" — but only
// after the upload, and the old check here only looked at the shape of the
// code, so "tpe1" (a code Vercel has never had) went through and the deploy
// failed for that one region.
//
// The relay store is a temp file and Vercel's API is a recorder: nothing here
// touches the real relay list, a real token or a real cloud account.
//
// Run: node tests/relay-deploy-region.test.mjs

import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const store = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ock-relayregion-")), "relays.json")
process.env.OPENCODE_CHAT_RELAY_STORE = store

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
    savedAccount: "",
    relays: [],
  }),
)

// Every call to Vercel is recorded and answered with a failure, so a deploy
// that gets past the region check can never create anything: the test only
// looks at whether Vercel was called at all, and with which region.
const VERCEL = "api.vercel.com"
const realFetch = globalThis.fetch
const calls = []
globalThis.fetch = async (url, init = {}) => {
  const target = new URL(String(url))
  if (target.host !== VERCEL) return realFetch(url, init)
  const body = init.body && typeof init.body === "string" ? init.body : ""
  let parsed = null
  try {
    parsed = body ? JSON.parse(body) : null
  } catch {}
  calls.push({ path: target.pathname, body: parsed })
  return new Response(JSON.stringify({ error: { code: "test_double", message: "the test never deploys" } }), {
    status: 400,
    headers: { "content-type": "application/json" },
  })
}

const { deployAndAddRelay, getPublicState } = await import("../server/relay-manager.mjs")
const deploy = (region, platform = "vercel") =>
  deployAndAddRelay({ platform, token: "token-vercel-0001", region, runtime: "bun", name: "", batch: true }, "en")

let passed = 0
const test = async (name, fn) => {
  try {
    await fn()
    passed += 1
    console.log(`ok ${passed} - ${name}`)
  } catch (e) {
    console.log(`NOT OK ${passed + 1} - ${name}\n     ${e?.message ?? e}`)
    process.exitCode = 1
  }
}

await test("a code Vercel does not have is refused before anything reaches Vercel", async () => {
  calls.length = 0
  await assert.rejects(deploy("tpe1"), /Vercel has no region "tpe1"/)
  assert.equal(calls.length, 0, `Vercel was called ${calls.length} time(s) for a region it does not have`)
})

await test("the refusal is in Persian when the request is in Persian", async () => {
  calls.length = 0
  await assert.rejects(
    deployAndAddRelay({ platform: "vercel", token: "token-vercel-0001", region: "tpe1", runtime: "bun", name: "", batch: true, lang: "fa" }),
    /ورسل منطقه‌ای با کد «tpe1» ندارد/,
  )
  assert.equal(calls.length, 0)
})

await test("the removed rewrite platform is refused before anything reaches Vercel", async () => {
  calls.length = 0
  await assert.rejects(deploy("fra1", "vercel-rewrite"), /Platform must be one of/)
  assert.equal(calls.length, 0, "no request leaves for a platform that no longer exists")
})

await test("no region still means Frankfurt, as before", async () => {
  calls.length = 0
  await assert.rejects(deploy(""), (e) => !/Vercel has no region/.test(e.message))
  assert.equal(calls.length, 1)
  assert.match(JSON.stringify(calls[0].body), /"fra1"/)
})

await test("Montreal (yul1), the region Vercel really has, is accepted and sent", async () => {
  calls.length = 0
  await assert.rejects(deploy("yul1"), (e) => !/Vercel has no region/.test(e.message))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].body.regions[0], "yul1")
  assert.equal(calls[0].body.projectSettings.serverlessFunctionRegion, "yul1")
})

await test("a region in capitals or with spaces is understood, not refused", async () => {
  calls.length = 0
  await assert.rejects(deploy(" YUL1 "), (e) => !/Vercel has no region/.test(e.message))
  assert.equal(calls[0].body.regions[0], "yul1")
})

await test("all 19 regions of Vercel's list are accepted", async () => {
  // vercel.com/docs/regions#region-list
  const official = ["arn1", "bom1", "cdg1", "cle1", "cpt1", "dub1", "fra1", "gru1", "hkg1", "hnd1", "iad1", "icn1", "kix1", "lhr1", "pdx1", "sfo1", "sin1", "syd1", "yul1"]
  for (const region of official) {
    calls.length = 0
    await assert.rejects(deploy(region), (e) => !/Vercel has no region/.test(e.message))
    assert.equal(calls[0].body.regions[0], region, region)
  }
})

await test("nothing was added to the relay list by any of this", async () => {
  assert.equal(getPublicState().relays.length, 0)
})

console.log(`\n${passed} passed`)
