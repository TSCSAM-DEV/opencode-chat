// Harness-mode tests: request conversion, direct provider calls (streaming and
// JSON), tool-call mapping into both SSE builders, error normalization and
// abort. The provider is a local fake that speaks the OpenAI wire format, so
// these tests need no network and no quota.
//
// Run: node tests/harness.test.mjs

import assert from "node:assert/strict"
import http from "node:http"
import {
  anthropicStopReason,
  anthropicToOpenAi,
  applySkillsToRequest,
  callProvider,
  harnessStreamOpener,
  openAiFinishReason,
  openAiToProvider,
} from "../server/api-harness.mjs"
import { makeAnthropicBuilder, makeOpenAiBuilder } from "../server/sse-format.mjs"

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

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// A Node response stand-in: records what a streaming handler writes.
function mockRes() {
  const listeners = new Map()
  return {
    statusCode: 0,
    headers: null,
    headersSent: false,
    writableEnded: false,
    writes: [],
    socket: null,
    writeHead(status, headers) {
      this.statusCode = status
      this.headers = headers
      this.headersSent = true
    },
    flushHeaders() {},
    write(chunk) {
      this.writes.push(String(chunk))
    },
    end() {
      this.writableEnded = true
    },
    on(event, fn) {
      listeners.set(event, fn)
    },
    removeListener(event, fn) {
      if (listeners.get(event) === fn) listeners.delete(event)
    },
    listenerCount() {
      return listeners.size
    },
  }
}

const listen = (server) =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`)))

const targetFor = (base) => ({
  id: "test-model",
  providerID: "fake",
  modelID: "test-model",
  name: "Test Model",
  baseUrl: `${base}/v1`,
  apiKey: "test-key",
  variants: [
    { id: "low", settings: { reasoningEffort: "low" } },
    { id: "max", settings: { reasoningEffort: "max" } },
  ],
  compatibility: { reasoningField: "reasoning_content" },
})

// Fake provider: records the request body/headers and hands control to `reply`.
function fakeProvider(reply) {
  const seen = { body: null, headers: null, path: "" }
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => {
      seen.path = req.url
      seen.headers = req.headers
      try {
        seen.body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")
      } catch {
        seen.body = null
      }
      reply(req, res, seen.body)
    })
  })
  return { server, seen }
}

const sse = (res, payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`)

// A tool-calling stream: reasoning, text, one tool whose arguments arrive in
// two fragments, a finish chunk and a usage-only chunk.
function streamToolCall(res) {
  res.writeHead(200, { "content-type": "text/event-stream" })
  sse(res, { choices: [{ index: 0, delta: { role: "assistant" } }] })
  sse(res, { choices: [{ index: 0, delta: { reasoning_content: "I should " } }] })
  sse(res, { choices: [{ index: 0, delta: { reasoning_content: "read it." } }] })
  sse(res, { choices: [{ index: 0, delta: { content: "Reading now." } }] })
  sse(res, {
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read_file", arguments: "" } }],
        },
      },
    ],
  })
  sse(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] } }] })
  sse(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] } }] })
  sse(res, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })
  sse(res, { choices: [], usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 } })
  res.write("data: [DONE]\n\n")
  res.end()
}

await test("openAiToProvider forwards tools, model, messages and parameters", async () => {
  const target = targetFor("http://example.test")
  const body = {
    model: "fake/test-model",
    temperature: 0.3,
    top_p: 0.8,
    max_completion_tokens: 500,
    stop: ["END"],
    reasoning_effort: "low",
    tools: [
      {
        type: "function",
        function: { name: "read_file", description: "Read", parameters: { type: "object", properties: {} } },
      },
    ],
    tool_choice: "auto",
    messages: [
      { role: "developer", content: "Be terse." },
      { role: "user", content: "read a.txt" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] },
      { role: "tool", tool_call_id: "call_1", content: "hello" },
    ],
  }
  const request = openAiToProvider(body, target, "max")
  assert.equal(request.model, "test-model", "the provider gets the bare model id")
  assert.equal(request.messages[0].role, "system", "developer becomes system")
  assert.equal(request.messages[1].role, "user")
  assert.equal(request.messages[2].tool_calls[0].function.name, "read_file")
  assert.equal(request.messages[2].content, null)
  assert.deepEqual(request.messages[3], { role: "tool", tool_call_id: "call_1", content: "hello" })
  assert.equal(request.tools[0].function.name, "read_file")
  assert.equal(request.tool_choice, "auto")
  assert.equal(request.temperature, 0.3)
  assert.equal(request.top_p, 0.8)
  assert.equal(request.max_tokens, 500, "max_completion_tokens maps to max_tokens")
  assert.deepEqual(request.stop, ["END"])
  assert.equal(request.reasoning_effort, "max", "the :variant suffix wins over reasoning_effort")
  assert.equal(request.stream, undefined, "streaming is decided by the caller, not the adapter")

  const noVariant = openAiToProvider({ ...body, model: "test-model" }, target, "")
  assert.equal(noVariant.reasoning_effort, "low", "explicit reasoning_effort is passed through without a variant")
})

await test("anthropicToOpenAi translates tool_use, tool_result, tools, choice and stop", async () => {
  const target = targetFor("http://example.test")
  const body = {
    model: "fake/test-model",
    max_tokens: 1000,
    temperature: 0.2,
    top_p: 0.9,
    stop_sequences: ["END"],
    system: [{ type: "text", text: "You are helpful." }],
    tools: [
      {
        name: "read_file",
        description: "Read a file",
        input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
    ],
    tool_choice: { type: "any" },
    messages: [
      { role: "user", content: "read a.txt" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Sure." },
          { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.txt" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "hello" }] },
          { type: "text", text: "now summarize" },
        ],
      },
    ],
  }
  const request = anthropicToOpenAi(body, target, "")
  assert.equal(request.model, "test-model")
  assert.deepEqual(request.messages[0], { role: "system", content: "You are helpful." })
  assert.deepEqual(request.messages[1], { role: "user", content: "read a.txt" })
  assert.equal(request.messages[2].role, "assistant")
  assert.equal(request.messages[2].content, "Sure.")
  assert.deepEqual(request.messages[2].tool_calls[0], {
    id: "toolu_1",
    type: "function",
    function: { name: "read_file", arguments: '{"path":"a.txt"}' },
  })
  assert.deepEqual(request.messages[3], { role: "tool", tool_call_id: "toolu_1", content: "hello" })
  assert.deepEqual(request.messages[4], { role: "user", content: "now summarize" })
  assert.equal(request.tools[0].function.name, "read_file")
  assert.deepEqual(request.tools[0].function.parameters.required, ["path"])
  assert.equal(request.tool_choice, "required", "any maps to required")
  assert.deepEqual(request.stop, ["END"])
  assert.equal(request.max_tokens, 1000)
  assert.equal(request.temperature, 0.2)
  assert.equal(request.top_p, 0.9)
})

await test("anthropicToOpenAi keeps images as OpenAI image parts and maps tool choices", async () => {
  const target = targetFor("http://example.test")
  const request = anthropicToOpenAi(
    {
      model: "test-model",
      max_tokens: 10,
      tool_choice: { type: "tool", name: "read_file" },
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
            { type: "text", text: "what is this?" },
          ],
        },
      ],
    },
    target,
  )
  const content = request.messages[0].content
  assert.ok(Array.isArray(content))
  assert.equal(content[0].type, "image_url")
  assert.equal(content[0].image_url.url, "data:image/png;base64,AAAA")
  assert.deepEqual(content[1], { type: "text", text: "what is this?" })
  assert.deepEqual(request.tool_choice, { type: "function", function: { name: "read_file" } })
})

await test("callProvider streams reasoning, text and tool calls and aggregates them", async () => {
  const { server, seen } = fakeProvider((req, res) => streamToolCall(res))
  const base = await listen(server)
  const target = targetFor(base)
  const events = []
  const result = await callProvider({
    target,
    request: {
      model: "test-model",
      messages: [{ role: "user", content: "read a.txt" }],
      tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: {} } } }],
    },
    onEvent: (ev) => events.push(ev),
  })
  server.close()

  assert.equal(seen.path, "/v1/chat/completions")
  assert.equal(seen.headers.authorization, "Bearer test-key")
  assert.equal(seen.body.model, "test-model")
  assert.equal(seen.body.stream, true)
  assert.equal(seen.body.tools[0].function.name, "read_file", "client tools reach the provider")

  const reasoning = events.filter((e) => e.kind === "delta" && e.block === "reasoning").map((e) => e.text).join("")
  const text = events.filter((e) => e.kind === "delta" && e.block === "text").map((e) => e.text).join("")
  assert.equal(reasoning, "I should read it.")
  assert.equal(text, "Reading now.")
  const args = events.filter((e) => e.kind === "tool_args").map((e) => e.delta).join("")
  assert.equal(args, '{"path":"a.txt"}')
  const called = events.filter((e) => e.kind === "tool_called")
  assert.equal(called.length, 1)
  assert.deepEqual(called[0], { kind: "tool_called", id: "call_1", name: "read_file", input: { path: "a.txt" } })

  assert.equal(result.text, "Reading now.")
  assert.equal(result.reasoning, "I should read it.")
  assert.deepEqual(result.toolCalls, [{ id: "call_1", name: "read_file", arguments: '{"path":"a.txt"}' }])
  assert.deepEqual(result.usage, { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 })
  assert.equal(result.finish, "tool_calls")
})

await test("callProvider accepts a provider that ignores stream:true and answers JSON", async () => {
  const { server } = fakeProvider((req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(
      JSON.stringify({
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: "Done.",
              tool_calls: [{ id: "call_9", type: "function", function: { name: "write_file", arguments: '{"path":"b.txt"}' } }],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
      }),
    )
  })
  const base = await listen(server)
  const result = await callProvider({ target: targetFor(base), request: { model: "test-model", messages: [] } })
  server.close()
  assert.equal(result.text, "Done.")
  assert.deepEqual(result.toolCalls, [{ id: "call_9", name: "write_file", arguments: '{"path":"b.txt"}' }])
  assert.equal(result.usage.total_tokens, 7)
  assert.equal(openAiFinishReason(result.finish, true), "tool_calls")
})

await test("OpenAI builder: provider tool calls become tool_calls chunks with one finish", async () => {
  const { server } = fakeProvider((req, res) => streamToolCall(res))
  const base = await listen(server)
  const chunks = []
  const builder = makeOpenAiBuilder({
    id: "chatcmpl-test",
    created: 123,
    model: "fake/test-model",
    includeUsage: true,
    send: (payload) => chunks.push(payload),
  })
  builder.start()
  const result = await callProvider({
    target: targetFor(base),
    request: { model: "test-model", messages: [] },
    onEvent: (ev) => {
      if (ev.kind === "delta" && ev.block === "reasoning") builder.reasoningDelta(ev.text)
      else if (ev.kind === "delta" && ev.block === "text") builder.textDelta(ev.text)
      else if (ev.kind === "tool_args") builder.toolArgsDelta(ev.id, ev.name, ev.delta)
      else if (ev.kind === "tool_called") builder.toolCall(ev.id, ev.name, ev.input)
    },
  })
  server.close()
  builder.usage(result.usage)
  builder.finish(openAiFinishReason(result.finish, result.toolCalls.length > 0))

  const payloads = chunks.filter((chunk) => chunk !== "[DONE]")
  assert.equal(chunks.filter((chunk) => chunk === "[DONE]").length, 1)
  const toolChunks = payloads.filter((chunk) => chunk.choices?.[0]?.delta?.tool_calls)
  assert.ok(toolChunks.length >= 2, "tool header plus argument fragments")
  const header = toolChunks[0].choices[0].delta.tool_calls[0]
  assert.equal(header.id, "call_1")
  assert.equal(header.type, "function")
  assert.equal(header.function.name, "read_file")
  const args = toolChunks.map((chunk) => chunk.choices[0].delta.tool_calls[0].function.arguments ?? "").join("")
  assert.equal(args, '{"path":"a.txt"}')
  assert.ok(!payloads.some((chunk) => chunk.choices?.[0]?.delta?.tool_calls?.some((call) => call.id === "call_1" && chunk !== toolChunks[0])), "the id is sent once")
  const finishes = payloads.filter((chunk) => chunk.choices?.[0]?.finish_reason)
  assert.equal(finishes.length, 1)
  assert.equal(finishes[0].choices[0].finish_reason, "tool_calls")
  const usageChunk = payloads.find((chunk) => Array.isArray(chunk.choices) && chunk.choices.length === 0)
  assert.deepEqual(usageChunk.usage, { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 })
})

await test("Anthropic builder: provider tool calls become a tool_use block with stop_reason tool_use", async () => {
  const { server } = fakeProvider((req, res) => streamToolCall(res))
  const base = await listen(server)
  const events = []
  const builder = makeAnthropicBuilder({
    id: "msg_test",
    model: "fake/test-model",
    send: (event, payload) => events.push({ event, payload }),
  })
  builder.start()
  const result = await callProvider({
    target: targetFor(base),
    request: { model: "test-model", messages: [] },
    onEvent: (ev) => {
      if (ev.kind === "delta" && ev.block === "reasoning") builder.thinkingDelta(ev.text)
      else if (ev.kind === "delta" && ev.block === "text") builder.textDelta(ev.text)
      else if (ev.kind === "tool_args") builder.toolArgsDelta(ev.id, ev.name, ev.delta)
      else if (ev.kind === "tool_called") builder.toolCall(ev.id, ev.name, ev.input)
    },
  })
  server.close()
  builder.usage(result.usage)
  builder.finish(anthropicStopReason(result.finish, result.toolCalls.length > 0))

  const names = events.map((e) => e.event)
  assert.equal(names[0], "message_start")
  assert.equal(names.at(-1), "message_stop")
  const starts = events.filter((e) => e.event === "content_block_start")
  assert.deepEqual(
    starts.map((e) => e.payload.content_block.type),
    ["thinking", "text", "tool_use"],
  )
  const toolStart = starts.find((e) => e.payload.content_block.type === "tool_use")
  assert.equal(toolStart.payload.content_block.id, "call_1")
  assert.equal(toolStart.payload.content_block.name, "read_file")
  const partial = events
    .filter((e) => e.event === "content_block_delta" && e.payload.delta.type === "input_json_delta")
    .map((e) => e.payload.delta.partial_json)
    .join("")
  assert.equal(partial, '{"path":"a.txt"}')
  const delta = events.find((e) => e.event === "message_delta")
  assert.equal(delta.payload.delta.stop_reason, "tool_use")
  assert.equal(delta.payload.usage.input_tokens, 12)
  assert.equal(delta.payload.usage.output_tokens, 7)
})

await test("provider errors are normalized (429 free usage, 401, 500)", async () => {
  const cases = [
    { status: 429, message: "FreeUsageLimitError", type: "rate_limit_error", code: "free_usage_limit" },
    { status: 401, message: "invalid api key", type: "authentication_error", code: "invalid_api_key" },
    { status: 500, message: "upstream exploded", type: "api_error", code: "http_500" },
  ]
  for (const item of cases) {
    const { server } = fakeProvider((req, res) => {
      res.writeHead(item.status, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: item.message, type: "x" } }))
    })
    const base = await listen(server)
    let caught = null
    try {
      await callProvider({ target: targetFor(base), request: { model: "test-model", messages: [] } })
    } catch (err) {
      caught = err
    }
    server.close()
    assert.ok(caught, `HTTP ${item.status} must throw`)
    assert.equal(caught.normalized.status, item.status)
    assert.equal(caught.normalized.type, item.type)
    assert.equal(caught.normalized.code, item.code)
    assert.ok(caught.normalized.message.includes(item.message))
  }
})

await test("abort cancels the provider request promptly", async () => {
  const { server } = fakeProvider((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    sse(res, { choices: [{ index: 0, delta: { content: "partial" } }] })
    // hold the stream open
  })
  const base = await listen(server)
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 120)
  const started = Date.now()
  let caught = null
  try {
    await callProvider({
      target: targetFor(base),
      request: { model: "test-model", messages: [] },
      signal: controller.signal,
    })
  } catch (err) {
    caught = err
  }
  const took = Date.now() - started
  server.close()
  assert.ok(caught, "aborted request throws")
  assert.ok(/abort/i.test(String(caught.name) + String(caught.message)), `abort error expected, got ${caught.name}`)
  assert.ok(took < 3000, `resolved promptly after abort (${took} ms)`)
})

await test("applySkillsToRequest injects skill instructions and names unknown ids", async () => {
  const request = { model: "test-model", messages: [{ role: "user", content: "hi" }], tools: [] }
  const rows = [
    { id: "report", name: "Report", description: "Write compact reports", content: "# Report\nBe brief." },
    { id: "browser", name: "Browser", content: "" },
  ]
  const out = applySkillsToRequest(request, rows, ["report", "browser", "ghost"])
  assert.equal(out.messages.length, 2)
  assert.equal(out.messages[0].role, "system")
  assert.ok(out.messages[0].content.includes("## Skill: Report"))
  assert.ok(out.messages[0].content.includes("Write compact reports"))
  assert.ok(out.messages[0].content.includes("# Report\nBe brief."))
  assert.ok(out.messages[0].content.includes("browser, ghost"), "unknown or empty skills are named, not dropped silently")
  assert.equal(out.messages[1].content, "hi")
  assert.deepEqual(out.tools, [])
  assert.equal(applySkillsToRequest(request, rows, []), request, "no skills leaves the request untouched")
})

await test("callProvider opens the client stream only after the provider accepted the request", async () => {
  // A rejected request must never open the stream: the caller still answers
  // with the provider's real HTTP status.
  const { server: denied } = fakeProvider((req, res) => {
    res.writeHead(429, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: { message: "Free usage limit reached", type: "FreeUsageLimitError" } }))
  })
  const deniedBase = await listen(denied)
  let opened = 0
  let caught = null
  try {
    await callProvider({
      target: targetFor(deniedBase),
      request: { model: "test-model", messages: [] },
      onOpen: () => {
        opened += 1
      },
    })
  } catch (err) {
    caught = err
  }
  denied.close()
  assert.ok(caught, "a rejected provider request throws")
  assert.equal(caught.normalized.status, 429)
  assert.equal(opened, 0, "onOpen must not run for a rejected request")

  // An accepted request opens the stream exactly once, before the first event.
  const { server: accepted } = fakeProvider((req, res) => streamToolCall(res))
  const acceptedBase = await listen(accepted)
  const order = []
  const result = await callProvider({
    target: targetFor(acceptedBase),
    request: { model: "test-model", messages: [] },
    onOpen: () => order.push("open"),
    onEvent: () => order.push("event"),
  })
  accepted.close()
  assert.deepEqual(order.slice(0, 2), ["open", "event"], "the stream opens before the first provider event")
  assert.equal(order.filter((entry) => entry === "open").length, 1, "onOpen runs exactly once")
  assert.equal(result.toolCalls.length, 1)
})

await test("harnessStreamOpener: open() commits the response once and close() ends it", async () => {
  const res = mockRes()
  const chunks = []
  const builder = makeOpenAiBuilder({
    id: "chatcmpl_open",
    created: 1,
    model: "test-model",
    send: (payload) => {
      chunks.push(payload)
      res.write(typeof payload === "string" ? payload : JSON.stringify(payload))
    },
  })
  const opener = harnessStreamOpener(res, builder, { graceMs: 5000, heartbeatMs: 40 })
  assert.equal(opener.started, false, "nothing is committed before open()")
  assert.equal(res.statusCode, 0)
  opener.open()
  assert.equal(opener.started, true)
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers["content-type"], "text/event-stream; charset=utf-8")
  assert.equal(chunks.length, 1, "the opening event is sent with the headers")
  opener.open()
  assert.equal(chunks.length, 1, "a second open is a no-op")
  builder.finish("stop")
  opener.close()
  assert.equal(res.writableEnded, true, "close() ends a committed response")
  assert.equal(res.listenerCount(), 0, "no close listener is left behind")
  assert.equal(chunks.at(-1), "[DONE]")
})

await test("harnessStreamOpener: a rejection inside the grace window leaves the response uncommitted", async () => {
  const res = mockRes()
  const chunks = []
  const builder = makeOpenAiBuilder({
    id: "chatcmpl_grace",
    created: 1,
    model: "test-model",
    send: (payload) => chunks.push(payload),
  })
  const opener = harnessStreamOpener(res, builder, { graceMs: 200, heartbeatMs: 40 })
  await wait(100)
  assert.equal(opener.started, false)
  assert.equal(res.statusCode, 0, "no SSE headers were committed")
  assert.equal(res.writes.length, 0, "no bytes were written")
  // The provider rejected: the handler answers with the real status itself.
  opener.close()
  await wait(300)
  assert.equal(opener.started, false, "the grace timer was cancelled")
  assert.equal(res.statusCode, 0)
  assert.equal(res.listenerCount(), 0)
  assert.equal(res.writableEnded, false, "an uncommitted response is not ended by the opener")
})

await test("harnessStreamOpener: a silent provider gets a committed stream and heartbeats after the grace window", async () => {
  const res = mockRes()
  const chunks = []
  const builder = makeOpenAiBuilder({
    id: "chatcmpl_slow",
    created: 1,
    model: "test-model",
    send: (payload) => {
      chunks.push(payload)
      res.write(typeof payload === "string" ? payload : JSON.stringify(payload))
    },
  })
  const opener = harnessStreamOpener(res, builder, { graceMs: 60, heartbeatMs: 40 })
  await wait(200)
  assert.equal(opener.started, true, "committed by the grace timer")
  assert.equal(res.statusCode, 200)
  const opening = chunks.filter((c) => c !== "[DONE]" && c.choices?.[0]?.delta?.role === "assistant")
  assert.equal(opening.length, 1, "the opening event is sent exactly once")
  assert.ok(res.writes.includes(": keep-alive\n\n"), "heartbeat comments keep the connection alive")
  // A late provider error still reaches the client, in-band.
  builder.fail({ type: "rate_limit_error", code: "rate_limit_exceeded", message: "late failure" })
  opener.close()
  assert.equal(res.writableEnded, true)
  assert.ok(chunks.some((c) => c?.error?.message === "late failure"), "the error event was sent")
  assert.equal(chunks.at(-1), "[DONE]")
})

const failed = process.exitCode === 1
console.log(`\n${passed} passed${failed ? ", FAILED" : ""}`)
if (failed) process.exit(1)
