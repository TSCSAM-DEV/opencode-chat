// Integration test for the API bridge: a fake engine (HTTP + SSE) feeds a
// scripted stream (reasoning + text + tool + a 429 error) through the REAL
// runCompletion() runner and the SSE formatters, and checks the nine SSE
// requirements end to end.
//
// Run: node tests/bridge.test.mjs

import assert from "node:assert/strict"
import http from "node:http"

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

// --- fake engine -----------------------------------------------------------
function makeEngine(script) {
  const sessions = new Map()
  let nextId = 0
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost")
    const json = (code, body) => {
      res.writeHead(code, { "content-type": "application/json" })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === "/api/session" && req.method === "POST") {
      const id = `ses_test_${++nextId}`
      sessions.set(id, { messages: [], scripted: script, started: false })
      return json(200, { data: { id } })
    }
    if (url.pathname.startsWith("/api/session/") && url.pathname.endsWith("/prompt") && req.method === "POST") {
      const id = url.pathname.split("/")[3]
      const s = sessions.get(id)
      if (!s) return json(404, {})
      s.started = true
      // fire the scripted events on the next tick
      setImmediate(() => {
        const events = s.scripted(id)
        for (const ev of events) {
          const alive = globalThis.__subs?.get(id)
          if (alive) alive(ev)
        }
        globalThis.__done?.get(id)?.()
      })
      return json(200, { ok: true })
    }
    if (url.pathname === "/api/event") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
      res.write(`data: ${JSON.stringify({ type: "server.connected", data: { stream: "x" } })}\n\n`)
      const subs = (globalThis.__subs ??= new Map())
      const sessionId = url.searchParams.get("session") // not used; we fan out by id
      res.on("close", () => {})
      // attach to every started session lazily: the runner reads this stream
      const pending = (globalThis.__pending ??= [])
      pending.push(res)
      return
    }
    if (url.pathname.startsWith("/api/session/") && url.pathname.endsWith("/message")) {
      const id = url.pathname.split("/")[3]
      const s = sessions.get(id)
      return json(200, { data: s?.messages ?? [] })
    }
    if (url.pathname.startsWith("/api/session/") && req.method === "DELETE") {
      const id = url.pathname.split("/")[3]
      sessions.delete(id)
      res.writeHead(204)
      return res.end()
    }
    return json(404, {})
  })
  return server
}

// The runner reads /api/event once per call. Simplest fake: one SSE response
// per call is opened before the prompt and closed after the last event.
function attachStreamToEngine(engine, sessionId, events, finishMessage) {
  const streamRes = globalThis.__pending?.shift()
  const writeEvent = (ev) => {
    if (!streamRes || streamRes.writableEnded) return
    streamRes.write(`data: ${JSON.stringify(ev)}\n\n`)
  }
  // Session id is only known to the runner; events carry it. To keep this
  // simple the engine is scripted per-session via the session id below.
  return { streamRes, writeEvent, finishMessage }
}

// A simpler, direct harness: mock the engine endpoints the runner calls, and
// drive the runner with a controllable SSE response.
function mockEngineFor(t, { events, messages }) {
  const calls = { sessions: 0, prompts: 0, deletes: 0 }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost")
    const json = (code, body) => {
      res.writeHead(code, { "content-type": "application/json" })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === "/api/session" && req.method === "POST") {
      calls.sessions += 1
      return json(200, { data: { id: "ses_x" } })
    }
    if (url.pathname === "/api/session/ses_x/prompt" && req.method === "POST") {
      calls.prompts += 1
      return json(200, { ok: true })
    }
    if (url.pathname === "/api/session/ses_x/model" && req.method === "POST") {
      calls.models = (calls.models || 0) + 1
      res.writeHead(204)
      return res.end()
    }
    if (url.pathname === "/api/session/ses_x/agent" && req.method === "POST") {
      calls.agents = (calls.agents || 0) + 1
      res.writeHead(204)
      return res.end()
    }
    if (url.pathname === "/api/event") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
      res.write(`data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`)
      let i = 0
      const tick = () => {
        if (res.writableEnded) return
        if (i < events.length) {
          res.write(`data: ${JSON.stringify(events[i++])}\n\n`)
          setImmediate(tick)
        } else {
          res.end()
        }
      }
      setImmediate(tick)
      return
    }
    if (url.pathname === "/api/session/ses_x/message") {
      return json(200, { data: messages })
    }
    if (url.pathname === "/api/session/ses_x" && req.method === "DELETE") {
      calls.deletes += 1
      res.writeHead(204)
      return res.end()
    }
    return json(404, {})
  })
  return { server, calls }
}

const listen = (server) =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`)))

const { runCompletion, makeOpenAiBuilder, makeAnthropicBuilder, freshIds } = await import("../server/api-bridge.mjs")

const SESSION_ID = "ses_x"
const blockedEvents = (sid) => [
  { type: "session.step.started", data: { sessionID: sid, assistantMessageID: "msg_1" } },
  { type: "session.reasoning.started", data: { sessionID: sid, assistantMessageID: "msg_1", ordinal: 0 } },
  { type: "session.reasoning.delta", data: { sessionID: sid, assistantMessageID: "msg_1", ordinal: 0, delta: "Let me " } },
  { type: "session.reasoning.delta", data: { sessionID: sid, assistantMessageID: "msg_1", ordinal: 0, delta: "think." } },
  { type: "session.reasoning.ended", data: { sessionID: sid, assistantMessageID: "msg_1", ordinal: 0, text: "Let me think." } },
  { type: "session.text.started", data: { sessionID: sid, assistantMessageID: "msg_1", ordinal: 0 } },
  { type: "session.text.delta", data: { sessionID: sid, assistantMessageID: "msg_1", ordinal: 0, delta: "Hello " } },
  { type: "session.text.delta", data: { sessionID: sid, assistantMessageID: "msg_1", ordinal: 0, delta: "world." } },
  { type: "session.text.ended", data: { sessionID: sid, assistantMessageID: "msg_1", ordinal: 0, text: "Hello world." } },
  { type: "session.tool.input.started", data: { sessionID: sid, assistantMessageID: "msg_1", id: "call_a", name: "files" } },
  { type: "session.tool.input.delta", data: { sessionID: sid, assistantMessageID: "msg_1", id: "call_a", delta: '{"action":' } },
  { type: "session.tool.input.delta", data: { sessionID: sid, assistantMessageID: "msg_1", id: "call_a", delta: '"read"}' } },
  { type: "session.tool.input.ended", data: { sessionID: sid, assistantMessageID: "msg_1", id: "call_a", text: '{"action":"read"}' } },
  { type: "session.tool.called", data: { sessionID: sid, assistantMessageID: "msg_1", id: "call_a", name: "files", input: { action: "read" } } },
  { type: "session.tool.success", data: { sessionID: sid, assistantMessageID: "msg_1", id: "call_a", content: [] } },
  { type: "session.execution.succeeded", data: { sessionID: sid } },
]

const finalMessages = [
  {
    id: "msg_1",
    type: "assistant",
    content: [
      { type: "reasoning", text: "Let me think." },
      { type: "text", text: "Hello world." },
      { type: "tool", id: "call_a", name: "files", state: { status: "completed", input: { action: "read" } } },
    ],
    tokens: { input: 100, output: 10, reasoning: 5 },
    model: { providerID: "opencode", id: "test-model" },
  },
]

await test("runCompletion streams reasoning/text blocks in order, keeps internal tools private and closes the session", async () => {
  const { server, calls } = mockEngineFor(null, {
    events: blockedEvents(SESSION_ID),
    messages: finalMessages,
  })
  const base = await listen(server)
  const blocks = []
  const result = await runCompletion({
    endpoint: base,
    auth: { authorization: "Bearer x" },
    workspace: "/tmp",
    model: "opencode/test-model",
    prompt: "hello",
    onBlock: (ev) => blocks.push(ev),
  })
  server.close()
  assert.equal(calls.sessions, 1)
  assert.equal(calls.prompts, 1)
  assert.equal(calls.deletes, 1, "session deleted after the call")
  const deltas = blocks.filter((b) => b.kind === "delta")
  assert.deepEqual(
    deltas.map((d) => `${d.block}:${d.text}`),
    ["reasoning:Let me ", "reasoning:think.", "text:Hello ", "text:world."],
  )
  assert.ok(!blocks.some((b) => b.kind === "tool_called"), "internal tool calls are not forwarded to the API client")
  assert.ok(!blocks.some((b) => b.kind === "tool_args"), "internal tool args are not forwarded")
  assert.equal(result.text, "Hello world.")
  assert.equal(result.reasoning, "Let me think.")
  assert.equal(result.usage.prompt_tokens, 100)
  assert.equal(result.error, null)
})

await test("runCompletion surfaces an engine error on the final message", async () => {
  const events = [
    { type: "session.step.failed", data: { sessionID: SESSION_ID, assistantMessageID: "msg_1", error: { status: 429, message: "FreeUsageLimitError", type: "FreeUsageLimitError" } } },
    { type: "session.execution.failed", data: { sessionID: SESSION_ID } },
  ]
  const messages = [{ id: "msg_1", type: "assistant", content: [], error: { status: 429, message: "FreeUsageLimitError", retryAfterMs: 600000 } }]
  const { server } = mockEngineFor(null, { events, messages })
  const base = await listen(server)
  const result = await runCompletion({ endpoint: base, auth: {}, workspace: "/tmp", model: "m", prompt: "hi", onBlock: () => {} })
  server.close()
  assert.equal(result.error.status, 429)
  assert.equal(result.error.type, "rate_limit_error")
  assert.ok(result.error.message.includes("retry in about"))
})

await test("full pipeline: engine blocks -> OpenAI builder produces contract-compliant chunks", async () => {
  const { server } = mockEngineFor(null, { events: blockedEvents(SESSION_ID), messages: finalMessages })
  const base = await listen(server)
  const ids = freshIds()
  const chunks = []
  const builder = makeOpenAiBuilder({ id: ids.id, created: ids.created, model: "opencode/test-model", send: (p) => chunks.push(p) })
  builder.start()
  const result = await runCompletion({
    endpoint: base,
    auth: {},
    workspace: "/tmp",
    model: "opencode/test-model",
    prompt: "hi",
    onBlock: (ev) => {
      if (ev.kind === "delta" && ev.block === "reasoning") builder.reasoningDelta(ev.text)
      else if (ev.kind === "delta" && ev.block === "text") builder.textDelta(ev.text)
    },
  })
  server.close()
  builder.usage(result.usage)
  builder.finish("stop")
  const json = chunks.filter((c) => c !== "[DONE]").map((c) => c.choices?.[0]?.delta ?? {})
  const ids2 = new Set(chunks.filter((c) => c !== "[DONE]").map((c) => c.id))
  assert.equal(ids2.size, 1, "one id")
  assert.equal(new Set(chunks.filter((c) => c !== "[DONE]").map((c) => c.created)).size, 1, "one created")
  const contentCalls = json.filter((d) => "content" in d && d.content)
  for (const d of json) {
    if ("reasoning_content" in d) assert.ok(!("content" in d), "no contradictory content on reasoning chunk")
  }
  const text = contentCalls.map((d) => d.content).join("")
  assert.equal(text, "Hello world.")
  assert.equal(json.filter((d) => d.tool_calls).length, 0, "no tool_calls chunk for internal tools")
  assert.equal(chunks.filter((c) => c === "[DONE]").length, 1)
  assert.equal(chunks.filter((c) => c !== "[DONE]" && c.choices?.[0]?.finish_reason).length, 1)
})

await test("full pipeline: engine blocks -> Anthropic builder lifecycle is sequential", async () => {
  const { server } = mockEngineFor(null, { events: blockedEvents(SESSION_ID), messages: finalMessages })
  const base = await listen(server)
  const events = []
  const builder = makeAnthropicBuilder({ id: "msg_t", model: "opencode/test-model", send: (event, payload) => events.push({ event, payload }) })
  builder.start()
  const result = await runCompletion({
    endpoint: base,
    auth: {},
    workspace: "/tmp",
    model: "opencode/test-model",
    prompt: "hi",
    onBlock: (ev) => {
      if (ev.kind === "delta" && ev.block === "reasoning") builder.thinkingDelta(ev.text)
      else if (ev.kind === "delta" && ev.block === "text") builder.textDelta(ev.text)
    },
  })
  server.close()
  builder.usage(result.usage)
  builder.finish("end_turn")
  const names = events.map((e) => e.event)
  assert.equal(names[0], "message_start")
  assert.equal(names.at(-1), "message_stop")
  let depth = 0
  let maxDepth = 0
  for (const n of names) {
    if (n === "content_block_start") depth++
    if (n === "content_block_stop") depth--
    maxDepth = Math.max(maxDepth, depth)
    assert.ok(depth >= 0)
  }
  assert.equal(depth, 0)
  assert.equal(maxDepth, 1, "one block open at a time")
  const starts = events.filter((e) => e.event === "content_block_start").map((e) => e.payload.content_block.type)
  assert.deepEqual(starts, ["thinking", "text"])
  assert.equal(events.filter((e) => e.payload?.content_block?.type === "tool_use").length, 0, "no tool_use block for internal tools")
})

await test("newest-first message list: the final answer wins over the tool-call message", async () => {
  // The engine's /message list is newest-first: idle, final assistant, tool-call
  // assistant, user. The bridge must read the final answer, not the last array
  // element (which is the tool-call message).
  const events = [
    { type: "session.text.started", data: { sessionID: SESSION_ID, assistantMessageID: "msg_final", ordinal: 0 } },
    { type: "session.text.delta", data: { sessionID: SESSION_ID, assistantMessageID: "msg_final", ordinal: 0, delta: "Final answer." } },
    { type: "session.text.ended", data: { sessionID: SESSION_ID, assistantMessageID: "msg_final", ordinal: 0, text: "Final answer." } },
    { type: "session.execution.succeeded", data: { sessionID: SESSION_ID } },
  ]
  const messages = [
    { id: "idle_1", type: "idle", time: { created: 3000 } },
    { id: "msg_final", type: "assistant", time: { created: 2500 }, finish: "stop", content: [{ type: "reasoning", text: "r" }, { type: "text", text: "Final answer." }], tokens: { input: 50, output: 5 }, model: { providerID: "opencode", id: "test-model" } },
    { id: "msg_tool", type: "assistant", time: { created: 1200 }, finish: "tool-calls", content: [{ type: "tool", id: "call_a", name: "files", state: { status: "completed", input: { action: "list" } } }] },
    { id: "msg_user", type: "user", time: { created: 1000 }, text: "hi" },
  ]
  const { server } = mockEngineFor(null, { events, messages })
  const base = await listen(server)
  const result = await runCompletion({ endpoint: base, auth: {}, workspace: "/tmp", model: "opencode/test-model", prompt: "hi", onBlock: () => {} })
  server.close()
  assert.equal(result.text, "Final answer.")
  assert.equal(result.reasoning, "r")
  assert.deepEqual(result.toolCalls, [])
  assert.equal(result.usage.prompt_tokens, 50)
})

await test("abort: runCompletion closes the session and reports aborted", async () => {
  // slow engine: one delta, then the SSE stream stays open until aborted
  const events = [
    { type: "session.text.started", data: { sessionID: SESSION_ID, ordinal: 0 } },
    { type: "session.text.delta", data: { sessionID: SESSION_ID, ordinal: 0, delta: "partial" } },
  ]
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost")
    const json = (c, b) => { res.writeHead(c, { "content-type": "application/json" }); res.end(JSON.stringify(b)) }
    if (url.pathname === "/api/session" && req.method === "POST") return json(200, { data: { id: SESSION_ID } })
    if (url.pathname === "/api/session/ses_x/prompt" && req.method === "POST") return json(200, { ok: true })
    if (url.pathname === "/api/session/ses_x/model" && req.method === "POST") { res.writeHead(204); return res.end() }
    if (url.pathname === "/api/session/ses_x/agent" && req.method === "POST") { res.writeHead(204); return res.end() }
    if (url.pathname === "/api/event") {
      res.writeHead(200, { "content-type": "text/event-stream" })
      for (const ev of events) res.write(`data: ${JSON.stringify(ev)}\n\n`)
      return // hold open until the client aborts
    }
    if (url.pathname === "/api/session/ses_x/message") return json(200, { data: [] })
    if (url.pathname === "/api/session/ses_x" && req.method === "DELETE") { res.writeHead(204); return res.end() }
    json(404, {})
  })
  const base = await listen(server)
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 150)
  const t0 = Date.now()
  const result = await runCompletion({
    endpoint: base,
    auth: {},
    workspace: "/tmp",
    model: "m",
    prompt: "hi",
    onBlock: () => {},
    signal: controller.signal,
  })
  const took = Date.now() - t0
  server.close()
  assert.equal(result.aborted, true, "aborted flag set")
  assert.ok(took < 3000, `resolved promptly after abort (${took} ms)`)
})

await test("runCompletion sets the requested model, variant and agent on the session and attaches skills", async () => {
  let setBody = null
  let setAgent = null
  let promptedModel = null
  let promptedAgent = null
  let promptedSkills = null
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost")
    const json = (c, b) => { res.writeHead(c, { "content-type": "application/json" }); res.end(JSON.stringify(b)) }
    const read = () => new Promise((resolve) => { let t = ""; req.on("data", (c) => (t += c)); req.on("end", () => resolve(t)) })
    if (url.pathname === "/api/session" && req.method === "POST") return json(200, { data: { id: SESSION_ID } })
    if (url.pathname === "/api/session/ses_x/model" && req.method === "POST") {
      return read().then((t) => { setBody = JSON.parse(t); res.writeHead(204); res.end() })
    }
    if (url.pathname === "/api/session/ses_x/agent" && req.method === "POST") {
      return read().then((t) => { setAgent = JSON.parse(t); res.writeHead(204); res.end() })
    }
    if (url.pathname === "/api/session/ses_x/prompt" && req.method === "POST") {
      return read().then((t) => { const b = JSON.parse(t); promptedModel = b.model ?? null; promptedAgent = b.agent ?? null; promptedSkills = b.skills ?? null; json(200, { ok: true }) })
    }
    if (url.pathname === "/api/event") {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(`data: ${JSON.stringify({ type: "session.execution.succeeded", data: { sessionID: SESSION_ID } })}\n\n`)
      return res.end()
    }
    if (url.pathname === "/api/session/ses_x/message") return json(200, { data: [] })
    if (url.pathname === "/api/session/ses_x" && req.method === "DELETE") { res.writeHead(204); return res.end() }
    json(404, {})
  })
  const base = await listen(server)
  await runCompletion({
    endpoint: base,
    auth: {},
    workspace: "/tmp",
    model: "opencode/deepseek-v4.1-flash-free",
    variant: "max",
    agent: "plan",
    skills: ["opencode", "report"],
    prompt: "hi",
    onBlock: () => {},
  })
  server.close()
  assert.deepEqual(setBody, { model: { providerID: "opencode", id: "deepseek-v4.1-flash-free", variant: "max" } })
  assert.deepEqual(setAgent, { agent: "plan" })
  assert.equal(promptedModel, null, "the prompt must not carry a model the engine ignores")
  assert.equal(promptedAgent, null, "the prompt must not carry an agent the engine ignores")
  assert.deepEqual(promptedSkills, [{ id: "opencode" }, { id: "report" }], "skills ride on the prompt like the panel's skill chips")
})

await test("adapters read skills from the request body (array of ids or objects)", async () => {
  const { adapterOpenAi, adapterAnthropic } = await import("../server/api-bridge.mjs")
  const base = { messages: [{ role: "user", content: "hi" }] }
  assert.deepEqual(adapterOpenAi({ ...base, skills: ["opencode"] }).skills, ["opencode"])
  assert.deepEqual(adapterOpenAi({ ...base, skillIds: ["report", "report", "browser"] }).skills, ["report", "browser"])
  assert.deepEqual(adapterOpenAi({ ...base, skills: [{ id: "opencode" }, "report"] }).skills, ["opencode", "report"])
  assert.deepEqual(adapterOpenAi(base).skills, [])
  assert.deepEqual(adapterAnthropic({ ...base, skills: ["browser"] }).skills, ["browser"])
})

await test("resolveModel accepts id, bare id, display name and a :variant suffix", async () => {
  const { resolveModel } = await import("../server/api-bridge.mjs")
  const models = [
    { id: "opencode/deepseek-v4.1-flash-free", name: "DeepSeek V4.1 Flash 1214 Free", variants: ["low", "high", "max"] },
    { id: "opencode/big-pickle", name: "Big Pickle" },
  ]
  assert.deepEqual(resolveModel(models, "opencode/deepseek-v4.1-flash-free"), { id: "opencode/deepseek-v4.1-flash-free", variant: "" })
  assert.deepEqual(resolveModel(models, "deepseek-v4.1-flash-free"), { id: "opencode/deepseek-v4.1-flash-free", variant: "" })
  assert.deepEqual(resolveModel(models, "DeepSeek V4.1 Flash 1214 Free"), { id: "opencode/deepseek-v4.1-flash-free", variant: "" })
  assert.deepEqual(resolveModel(models, "opencode/deepseek-v4.1-flash-free:max"), { id: "opencode/deepseek-v4.1-flash-free", variant: "max" })
  assert.equal(resolveModel(models, "nope"), null)
})

const failed = process.exitCode === 1 || passed !== 9
console.log(`\n${passed} passed${failed ? ", FAILED" : ""}`)
if (failed) process.exit(1)
