// SSE formatter core: one block open at a time, stable ids per response, no
// empty/contradictory fields, exact-once termination, and error translation.
// Kept free of engine/HTTP dependencies so it is unit-testable in isolation
// (see tests/sse-format.test.mjs).

export const FLUSH_INTERVAL_MS = 40

export function freshIds(prefix = "chatcmpl") {
  return {
    id: `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    created: Math.floor(Date.now() / 1000),
  }
}

// Translate an upstream/engine error into a protocol-neutral shape:
// status + type + code + message. The HTTP layer and both formatters use it.
export function normalizeError(status, message, retryAfterMs = 0) {
  const s = Number(status) || 0
  const text = String(message || "the model returned an error")
  const lower = text.toLowerCase()
  let type = "api_error"
  let code = s ? `http_${s}` : "model_error"
  let outStatus = s || 502
  if (s === 429 || /\b429\b|free.?usage|rate.?limit|too many requests|quota/.test(lower)) {
    type = "rate_limit_error"
    code = /free.?usage/.test(lower) ? "free_usage_limit" : "rate_limit_exceeded"
    outStatus = 429
  } else if (s === 401 || s === 403 || /unauthor|forbidden|invalid.*key/.test(lower)) {
    type = "authentication_error"
    code = s === 403 ? "forbidden" : "invalid_api_key"
    outStatus = s || 401
  } else if (s === 404 || /not found|unknown model/.test(lower)) {
    type = "not_found_error"
    code = "not_found"
    outStatus = 404
  } else if (/timeout|timed out|deadline/.test(lower)) {
    type = "timeout_error"
    code = "timeout"
    outStatus = s || 504
  } else if (s >= 400 && s < 500) {
    type = "invalid_request_error"
    outStatus = s
  } else if (s >= 500 || !s) {
    type = "api_error"
    outStatus = s || 502
  }
  const retrySeconds = retryAfterMs > 0 ? Math.ceil(retryAfterMs / 1000) : 0
  return {
    status: outStatus,
    type,
    code,
    message: retrySeconds > 0 ? `${text} (retry in about ${Math.ceil(retrySeconds / 60)} min)` : text,
    retryAfterSeconds: retrySeconds,
  }
}

export function sniffReasoningMode(model) {
  return /think/i.test(String(model || "")) || String(model || "").endsWith(":think-tag") ? "tag" : "field"
}

// Strip <think>...</think> from accumulated text and return the visible part.
// Used by the "tag" reasoning format for harnesses that do not understand a
// separate reasoning_content field.
export function stripThinkTag(text) {
  return String(text || "")
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/^[\s\S]*?<\/think>/g, "")
}

function isAbortSignalError(err) {
  return Boolean(err) && (err.name === "AbortError" || /aborted/i.test(String(err.message || "")))
}

function parseLoose(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// OpenAI chat.completion chunk builder
//
// Contract (SSE #1-#5,#8):
//   - one delta stream, one block type open at a time; when the block type
//     changes (reasoning -> text) the previous is implicitly closed by the
//     client because no empty/contradictory field is emitted
//   - id/created/model never change inside one response
//   - reasoning_content chunks carry only reasoning_content (no content: "")
//     and text chunks carry only content
//   - tool_calls deltas are emitted once per tool, arguments are streamed
//     verbatim and only as valid JSON fragments
//   - finish_reason is sent exactly once with the last content chunk, then a
//     final usage chunk (when included) and [DONE]
//   - tiny consecutive same-type deltas are buffered up to FLUSH_INTERVAL_MS
//     and flushed immediately at block change / end
// ---------------------------------------------------------------------------
export function makeOpenAiBuilder({ id, created, model, includeUsage = false, send, reasoning = "field" }) {
  const ids = { id, created, model }
  let block = null // "reasoning" | "text" | "tool" | null
  let finished = false
  let pending = ""
  let flushTimer = null
  let usage = null
  const openTools = new Map() // id -> { index, sentName, args }
  let nextToolIndex = 0

  const rawSend = (payload) => send(payload)
  const emit = (payload) => {
    if (!finished) rawSend(payload)
  }

  const chunk = (delta, finish = null) => ({
    id: ids.id,
    object: "chat.completion.chunk",
    created: ids.created,
    model: ids.model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })

  const flush = () => {
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    if (!pending) return
    const text = pending
    pending = ""
    if (block === "reasoning") emit(chunk(reasoning === "tag" ? { content: `<think>${text}</think>` } : { reasoning_content: text }))
    else if (block === "text") emit(chunk({ content: text }))
  }

  const schedule = () => {
    if (flushTimer) return
    flushTimer = setTimeout(() => {
      flushTimer = null
      flush()
    }, FLUSH_INTERVAL_MS)
  }

  const setBlock = (next) => {
    if (block === next) return
    flush()
    block = next
  }

  const toolHeader = (toolId, name, rawArgs) => {
    const index = nextToolIndex++
    openTools.set(toolId, { index, args: rawArgs, headerSent: true })
    emit(
      chunk({
        tool_calls: [
          {
            index,
            id: toolId,
            type: "function",
            function: { name: name || "tool", arguments: rawArgs },
          },
        ],
      }),
    )
    return openTools.get(toolId)
  }

  return {
    get finished() {
      return finished
    },
    start() {
      emit(chunk({ role: "assistant" }))
    },
    reasoningDelta(text) {
      if (finished || !text) return
      setBlock("reasoning")
      pending += text
      schedule()
    },
    textDelta(text) {
      if (finished || !text) return
      setBlock("text")
      pending += text
      schedule()
    },
    // Tool call opens: send the header exactly once per tool; arguments then
    // stream in toolArgsDelta as raw JSON fragments under the same index.
    toolStart(toolId, name, rawArgs = "") {
      if (finished || openTools.has(toolId)) return
      flush()
      block = "tool"
      toolHeader(toolId, name, rawArgs)
    },
    toolArgsDelta(toolId, name, jsonChunk) {
      if (finished || !jsonChunk) return
      let t = openTools.get(toolId)
      if (!t) {
        flush()
        block = "tool"
        t = toolHeader(toolId, name || "tool", "")
      }
      block = "tool"
      t.args += jsonChunk
      emit(chunk({ tool_calls: [{ index: t.index, function: { arguments: jsonChunk } }] }))
    },
    toolCall(toolId, name, input) {
      if (finished) return
      const args = typeof input === "string" ? input : JSON.stringify(input ?? {})
      flush()
      if (!openTools.has(toolId)) {
        toolHeader(toolId, name, args)
      } else {
        const t = openTools.get(toolId)
        // Arguments may already have been streamed through toolArgsDelta;
        // only send what is missing so the JSON is never duplicated.
        if (t.args && JSON.stringify(parseLoose(t.args)) === JSON.stringify(parseLoose(args))) {
          // already complete
        } else if (!t.args) {
          t.args = args
          emit(chunk({ tool_calls: [{ index: t.index, function: { arguments: args } }] }))
        } else {
          const extra = args.startsWith(t.args) ? args.slice(t.args.length) : args
          if (extra) {
            t.args = args
            emit(chunk({ tool_calls: [{ index: t.index, function: { arguments: extra } }] }))
          }
        }
      }
      block = null
    },
    usage(value) {
      usage = value || null
    },
    // Error delivered as a standard error event, then a clean stop. Nothing
    // may be emitted after it.
    fail(error) {
      if (finished) return
      finished = true
      if (flushTimer) {
        clearTimeout(flushTimer)
        flushTimer = null
      }
      // emit() is guarded by finished, so write through the raw channel.
      rawSend({ error })
      rawSend("[DONE]")
    },
    finish(reason = "stop") {
      if (finished) return
      flush()
      finished = true
      rawSend(chunk({}, reason))
      if (includeUsage && usage) {
        rawSend({
          id: ids.id,
          object: "chat.completion.chunk",
          created: ids.created,
          model: ids.model,
          choices: [],
          usage,
        })
      }
      rawSend("[DONE]")
    },
  }
}

// ---------------------------------------------------------------------------
// Anthropic Messages SSE builder
//
// Emits the full Anthropic lifecycle:
//   message_start
//   content_block_start / content_block_delta (thinking_delta, text_delta,
//     input_json_delta) / content_block_stop   -- one block open at a time
//   message_delta (stop_reason + usage) / message_stop
// ---------------------------------------------------------------------------
export function makeAnthropicBuilder({ id, model, send }) {
  const ids = { id, model }
  let block = null // { type: "thinking"|"text"|"tool_use", index, id }
  let nextIndex = 0
  let finished = false
  let usage = { input_tokens: 0, output_tokens: 0 }
  const tools = new Map()

  const emit = (event, data) => {
    if (finished) return
    send(event, data)
  }

  const closeBlock = () => {
    if (!block) return
    emit("content_block_stop", { type: "content_block_stop", index: block.index })
    block = null
  }

  const openBlock = (type, extra = {}) => {
    closeBlock()
    const index = nextIndex++
    block = { type, index, ...extra }
    if (type === "thinking") emit("content_block_start", { type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } })
    else if (type === "text") emit("content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } })
    else if (type === "tool_use") emit("content_block_start", { type: "content_block_start", index, content_block: { type: "tool_use", id: extra.id, name: extra.name, input: {} } })
  }

  return {
    get finished() {
      return finished
    },
    start() {
      emit("message_start", {
        type: "message_start",
        message: {
          id: ids.id,
          type: "message",
          role: "assistant",
          content: [],
          model: ids.model,
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      })
    },
    thinkingDelta(text) {
      if (finished || !text) return
      if (!block || block.type !== "thinking") openBlock("thinking")
      emit("content_block_delta", { type: "content_block_delta", index: block.index, delta: { type: "thinking_delta", thinking: text } })
    },
    textDelta(text) {
      if (finished || !text) return
      if (!block || block.type !== "text") openBlock("text")
      emit("content_block_delta", { type: "content_block_delta", index: block.index, delta: { type: "text_delta", text } })
    },
    toolStart(toolId, name, rawArgs = "") {
      if (finished) return
      if (tools.has(toolId)) return
      openBlock("tool_use", { id: toolId, name: name || "tool" })
      tools.set(toolId, { index: block.index, args: rawArgs, started: true })
      if (rawArgs) emit("content_block_delta", { type: "content_block_delta", index: block.index, delta: { type: "input_json_delta", partial_json: rawArgs } })
    },
    toolArgsDelta(toolId, name, jsonChunk) {
      if (finished || !jsonChunk) return
      let t = tools.get(toolId)
      if (!t) {
        this.toolStart(toolId, name || "tool", "")
        t = tools.get(toolId)
      }
      // If another block got opened meanwhile, re-open this tool block at a
      // new index and replay the arguments, because Anthropic blocks are
      // sequential and cannot be interleaved.
      if (!block || block.type !== "tool_use" || block.index !== t.index) {
        openBlock("tool_use", { id: toolId, name: name || "tool" })
        t.index = block.index
        if (t.args) emit("content_block_delta", { type: "content_block_delta", index: block.index, delta: { type: "input_json_delta", partial_json: t.args } })
      }
      t.args += jsonChunk
      emit("content_block_delta", { type: "content_block_delta", index: block.index, delta: { type: "input_json_delta", partial_json: jsonChunk } })
    },
    toolCall(toolId, name, input) {
      if (finished) return
      const args = typeof input === "string" ? input : JSON.stringify(input ?? {})
      const t = tools.get(toolId)
      if (!t) {
        openBlock("tool_use", { id: toolId, name: name || "tool" })
        tools.set(toolId, { index: block.index, args, started: true })
        emit("content_block_delta", { type: "content_block_delta", index: block.index, delta: { type: "input_json_delta", partial_json: args } })
        return
      }
      // Arguments may already have been streamed through toolArgsDelta; emit
      // only the missing tail so the JSON block is never duplicated.
      const same = t.args && JSON.stringify(parseLoose(t.args)) === JSON.stringify(parseLoose(args))
      if (same) return
      if (!t.args) {
        t.args = args
        emit("content_block_delta", { type: "content_block_delta", index: t.index, delta: { type: "input_json_delta", partial_json: args } })
        return
      }
      const extra = args.startsWith(t.args) ? args.slice(t.args.length) : args
      if (!extra) return
      t.args = args
      emit("content_block_delta", { type: "content_block_delta", index: t.index, delta: { type: "input_json_delta", partial_json: extra } })
    },
    usage(value) {
      if (!value) return
      usage = { input_tokens: value.prompt_tokens ?? value.input_tokens ?? 0, output_tokens: value.completion_tokens ?? value.output_tokens ?? 0 }
    },
    fail(error) {
      if (finished) return
      finished = true
      send("error", { type: "error", error: { type: error.type || "api_error", message: error.message || "error", code: error.code } })
    },
    finish(stopReason = "end_turn") {
      if (finished) return
      closeBlock()
      finished = true
      send("message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage })
      send("message_stop", { type: "message_stop" })
    },
  }
}

export { isAbortSignalError }
