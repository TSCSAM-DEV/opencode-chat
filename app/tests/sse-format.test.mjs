// Unit test for the SSE formatter core (sse-format.mjs).
//
// Feeds a synthetic engine block stream (reasoning + text + tool args split
// across chunks + an error) into the OpenAI chunk builder and the Anthropic
// builder, then checks the 9 SSE requirements:
//   1. block state machine: one block open at a time, stable index
//   2. stable ids (id/model/tool_call_id) in every chunk
//   3. no empty/contradictory fields (no content:"" while reasoning_content)
//   4. tool_calls JSON stays valid, no duplicated or missing arguments
//   5. exactly one finish (finish_reason + [DONE] / message_stop + usage)
//   6. abort cancels the stream cleanly
//   7. errors become a standard error event
//   8. micro-chunk buffering merges consecutive same-type deltas
//   9. the whole pipeline keeps block order and counts
//
// Run: node tests/sse-format.test.mjs

import assert from "node:assert/strict"
import {
  FLUSH_INTERVAL_MS,
  freshIds,
  makeAnthropicBuilder,
  makeOpenAiBuilder,
  normalizeError,
} from "../server/sse-format.mjs"

let passed = 0
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1
      console.log(`ok ${passed} - ${name}`)
    })
    .catch((err) => {
      console.error(`not ok - ${name}`)
      console.error(err)
      process.exitCode = 1
    })
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

// Synthetic block stream: reasoning, text, a tool call whose arguments are
// split across three chunks, then more text.
function syntheticBlocks() {
  return [
    { kind: "start", block: "reasoning" },
    { kind: "delta", block: "reasoning", text: "I should " },
    { kind: "delta", block: "reasoning", text: "check the file." },
    { kind: "end", block: "reasoning" },
    { kind: "start", block: "text" },
    { kind: "delta", block: "text", text: "Let me " },
    { kind: "delta", block: "text", text: "look." },
    { kind: "end", block: "text" },
    { kind: "tool_args", id: "call_1", name: "files", delta: '{"action":' },
    { kind: "tool_args", id: "call_1", name: "files", delta: '"read","path":' },
    { kind: "tool_args", id: "call_1", name: "files", delta: '"a.txt"}' },
    { kind: "tool_called", id: "call_1", name: "files", input: { action: "read", path: "a.txt" } },
    { kind: "start", block: "text" },
    { kind: "delta", block: "text", text: "Done." },
    { kind: "end", block: "text" },
  ]
}

function feedOpenAi(blocks, { includeUsage = true, reasoning = "field" } = {}) {
  const ids = freshIds("chatcmpl")
  const chunks = []
  const builder = makeOpenAiBuilder({
    id: ids.id,
    created: ids.created,
    model: "opencode/test-model",
    includeUsage,
    reasoning,
    send: (payload) => chunks.push(payload),
  })
  builder.start()
  for (const ev of blocks) {
    if (ev.kind === "start" || ev.kind === "end") continue
    if (ev.block === "reasoning" && ev.kind === "delta") builder.reasoningDelta(ev.text)
    else if (ev.block === "text" && ev.kind === "delta") builder.textDelta(ev.text)
    else if (ev.kind === "tool_args") builder.toolArgsDelta(ev.id, ev.name, ev.delta)
    else if (ev.kind === "tool_called") builder.toolCall(ev.id, ev.name, ev.input)
  }
  builder.usage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 })
  builder.finish("tool_calls")
  return { chunks, ids }
}

function feedAnthropic(blocks) {
  const ids = freshIds("msg")
  const events = []
  const builder = makeAnthropicBuilder({
    id: ids.id,
    model: "opencode/test-model",
    send: (event, payload) => events.push({ event, payload }),
  })
  builder.start()
  for (const ev of blocks) {
    if (ev.kind === "start" || ev.kind === "end") continue
    if (ev.block === "reasoning" && ev.kind === "delta") builder.thinkingDelta(ev.text)
    else if (ev.block === "text" && ev.kind === "delta") builder.textDelta(ev.text)
    else if (ev.kind === "tool_args") builder.toolArgsDelta(ev.id, ev.name, ev.delta)
    else if (ev.kind === "tool_called") builder.toolCall(ev.id, ev.name, ev.input)
  }
  builder.usage({ input_tokens: 10, output_tokens: 5 })
  builder.finish("tool_use")
  return { events, ids }
}

await test("OpenAI: stable ids in every chunk", () => {
  const { chunks, ids } = feedOpenAi(syntheticBlocks())
  for (const c of chunks) {
    if (c === "[DONE]") continue
    if (c.error) continue
    assert.equal(c.id, ids.id)
    assert.equal(c.created, ids.created)
    assert.equal(c.model, "opencode/test-model")
  }
})

await test("OpenAI: reasoning uses reasoning_content and never empty content", () => {
  const { chunks } = feedOpenAi(syntheticBlocks())
  const deltas = chunks.filter((c) => c.choices?.[0]?.delta).map((c) => c.choices[0].delta)
  const reasoningDeltas = deltas.filter((d) => "reasoning_content" in d)
  assert.ok(reasoningDeltas.length >= 1, "reasoning_content emitted")
  for (const d of reasoningDeltas) {
    assert.ok(!("content" in d), "reasoning delta must not carry content")
    assert.equal(typeof d.reasoning_content, "string")
  }
  const contentDeltas = deltas.filter((d) => "content" in d)
  assert.ok(contentDeltas.length >= 1)
  for (const d of contentDeltas) assert.ok(!("reasoning_content" in d))
  const joined = contentDeltas.map((d) => d.content).join("")
  assert.equal(joined, "Let me look.Done.")
  const joinedReasoning = reasoningDeltas.map((d) => d.reasoning_content).join("")
  assert.equal(joinedReasoning, "I should check the file.")
})

await test("OpenAI: micro chunks are merged in one block and flushed at block change", async () => {
  const ids = freshIds("chatcmpl")
  const chunks = []
  const builder = makeOpenAiBuilder({
    id: ids.id,
    created: ids.created,
    model: "m",
    send: (p) => chunks.push(p),
  })
  builder.start()
  for (let i = 0; i < 50; i++) builder.textDelta("x")
  // before the flush interval no content chunk should exist other than role
  const before = chunks.filter((c) => c.choices?.[0]?.delta?.content).length
  assert.equal(before, 0, "buffered during the interval")
  await wait(FLUSH_INTERVAL_MS + 30)
  const contentChunks = chunks.filter((c) => c.choices?.[0]?.delta?.content)
  assert.equal(contentChunks.length, 1)
  assert.equal(contentChunks[0].choices[0].delta.content, "x".repeat(50))
  builder.reasoningDelta("r")
  // block change flushes the text and opens the reasoning block right away
  const afterChange = chunks.filter((c) => c.choices?.[0]?.delta?.content).length
  assert.equal(afterChange, 1)
  builder.finish("stop")
  assert.equal(chunks.at(-1), "[DONE]")
})

await test("OpenAI: tool_calls arguments form valid JSON with one header per tool", () => {
  const { chunks } = feedOpenAi(syntheticBlocks())
  const toolChunks = chunks.filter((c) => c.choices?.[0]?.delta?.tool_calls)
  assert.ok(toolChunks.length >= 1)
  const headers = toolChunks.filter((c) => c.choices[0].delta.tool_calls[0].id)
  assert.equal(headers.length, 1, "one header chunk per tool")
  const first = headers[0].choices[0].delta.tool_calls[0]
  assert.equal(first.type, "function")
  assert.equal(first.function.name, "files")
  const args = toolChunks.map((c) => c.choices[0].delta.tool_calls[0].function.arguments).join("")
  assert.deepEqual(JSON.parse(args), { action: "read", path: "a.txt" })
  const indices = new Set(toolChunks.map((c) => c.choices[0].delta.tool_calls[0].index))
  assert.deepEqual([...indices], [0])
})

await test("OpenAI: exactly one finish_reason, one usage chunk, one [DONE]", () => {
  const { chunks } = feedOpenAi(syntheticBlocks(), { includeUsage: true })
  const finishes = chunks.filter((c) => c !== "[DONE]" && c.choices?.[0]?.finish_reason)
  assert.equal(finishes.length, 1)
  assert.equal(finishes[0].choices[0].finish_reason, "tool_calls")
  const done = chunks.filter((c) => c === "[DONE]")
  assert.equal(done.length, 1)
  const usage = chunks.filter((c) => c !== "[DONE]" && Array.isArray(c.choices) && c.choices.length === 0 && c.usage)
  assert.equal(usage.length, 1)
  assert.deepEqual(usage[0].usage, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 })
  assert.equal(chunks.at(-1), "[DONE]")
})

await test("OpenAI: error becomes one error event then [DONE]", () => {
  const ids = freshIds("chatcmpl")
  const chunks = []
  const builder = makeOpenAiBuilder({ id: ids.id, created: ids.created, model: "m", send: (p) => chunks.push(p) })
  builder.start()
  builder.textDelta("partial")
  builder.fail({ message: "FreeUsageLimitError", type: "rate_limit_error", code: "free_usage_limit" })
  // nothing may be emitted after fail
  builder.textDelta("after")
  builder.finish("stop")
  const errors = chunks.filter((c) => c && c.error)
  assert.equal(errors.length, 1)
  assert.equal(errors[0].error.type, "rate_limit_error")
  assert.equal(chunks.filter((c) => c === "[DONE]").length, 1)
  assert.equal(chunks.at(-1), "[DONE]")
})

await test("Anthropic: full lifecycle message_start..content_block..message_stop", () => {
  const { events, ids } = feedAnthropic(syntheticBlocks())
  const names = events.map((e) => e.event)
  assert.equal(names[0], "message_start")
  assert.equal(names.at(-1), "message_stop")
  assert.equal(names.filter((n) => n === "message_start").length, 1)
  assert.equal(names.filter((n) => n === "message_stop").length, 1)
  assert.equal(names.filter((n) => n === "message_delta").length, 1)
  // every content_block_start has a matching stop, in order
  let depth = 0
  let maxDepth = 0
  for (const n of names) {
    if (n === "content_block_start") depth += 1
    if (n === "content_block_stop") depth -= 1
    maxDepth = Math.max(maxDepth, depth)
    assert.ok(depth >= 0, "stop without start")
  }
  assert.equal(depth, 0)
  assert.equal(maxDepth, 1, "one block open at a time")
  const starts = events.filter((e) => e.event === "content_block_start").map((e) => e.payload.content_block.type)
  assert.deepEqual(starts, ["thinking", "text", "tool_use", "text"])
  const indices = events.filter((e) => e.event === "content_block_start").map((e) => e.payload.index)
  assert.deepEqual(indices, [0, 1, 2, 3])
  // deltas carry the right delta kinds per block type
  for (const e of events.filter((x) => x.event === "content_block_delta")) {
    const type = e.payload.delta.type
    assert.ok(["thinking_delta", "text_delta", "input_json_delta"].includes(type))
  }
  // the tool block's arguments parse as JSON
  const json = events
    .filter((e) => e.event === "content_block_delta" && e.payload.delta.type === "input_json_delta")
    .map((e) => e.payload.delta.partial_json)
    .join("")
  assert.deepEqual(JSON.parse(json), { action: "read", path: "a.txt" })
  // message_delta carries stop_reason and usage
  const md = events.find((e) => e.event === "message_delta")
  assert.equal(md.payload.delta.stop_reason, "tool_use")
  assert.deepEqual(md.payload.usage, { input_tokens: 10, output_tokens: 5 })
  const ms = events[0].payload.message
  assert.equal(ms.id, ids.id)
  assert.equal(ms.role, "assistant")
})

await test("Anthropic: error becomes a standard error event and stops", () => {
  const events = []
  const builder = makeAnthropicBuilder({ id: "msg_1", model: "m", send: (event, payload) => events.push({ event, payload }) })
  builder.start()
  builder.fail({ type: "rate_limit_error", message: "FreeUsageLimitError", code: "free_usage_limit" })
  builder.textDelta("after")
  builder.finish("end_turn")
  assert.equal(events.at(-1).event, "error")
  assert.equal(events.at(-1).payload.type, "error")
  assert.equal(events.at(-1).payload.error.type, "rate_limit_error")
  assert.equal(events.filter((e) => e.event === "message_stop").length, 0)
})

await test("normalizeError maps 429, auth, timeout and unknown errors", () => {
  assert.equal(normalizeError(429, "FreeUsageLimitError").type, "rate_limit_error")
  assert.equal(normalizeError(429, "Free usage limit reached").code, "free_usage_limit")
  assert.equal(normalizeError(401, "invalid key").type, "authentication_error")
  assert.equal(normalizeError(404, "Unknown model: x").type, "not_found_error")
  assert.equal(normalizeError(0, "timed out after 30s").type, "timeout_error")
  assert.equal(normalizeError(503, "all relays 429").type, "rate_limit_error")
  assert.equal(normalizeError(503, "all relays 429").status, 429)
  assert.equal(normalizeError(500, "boom").status, 500)
  assert.equal(normalizeError(0, "random").status, 502)
  const retry = normalizeError(429, "slow down", 120_000)
  assert.ok(retry.message.includes("retry in about 2 min"))
  assert.equal(retry.retryAfterSeconds, 120)
})

await test("Abort: fail() is a no-op after finish and vice versa", () => {
  const ids = freshIds("chatcmpl")
  const chunks = []
  const builder = makeOpenAiBuilder({ id: ids.id, created: ids.created, model: "m", send: (p) => chunks.push(p) })
  builder.start()
  builder.finish("stop")
  const countAfterFinish = chunks.length
  builder.textDelta("late")
  builder.fail({ error: { message: "late error" } })
  builder.finish("stop")
  assert.equal(chunks.length, countAfterFinish, "no output after finish")
  assert.equal(chunks.filter((c) => c === "[DONE]").length, 1)
})

await test("Block order: reasoning then text then tool then text is preserved", () => {
  const { chunks } = feedOpenAi(syntheticBlocks())
  const sequence = []
  for (const c of chunks) {
    const d = c?.choices?.[0]?.delta
    if (!d) continue
    const kind = "reasoning_content" in d ? "reasoning" : "content" in d ? "text" : "tool_calls" in d ? "tool" : null
    if (kind && sequence.at(-1) !== kind) sequence.push(kind)
  }
  assert.deepEqual(sequence, ["reasoning", "text", "tool", "text"])
})

const failed = process.exitCode === 1 || passed !== 11
console.log(`\n${passed} passed${failed ? ", FAILED" : ""}`)
if (failed) process.exit(1)
