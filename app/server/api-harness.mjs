// Harness mode: the panel acts as a plain model provider.
//
// In agent mode (no tools in the request) the engine runs its own loop with
// its own tools and the API client only sees the final answer. That is wrong
// for a client that sends `tools`: the client owns those tools and must
// receive tool_calls to execute them itself. Harness mode therefore calls the
// OpenAI-compatible provider behind the chosen model directly (baseURL/apiKey
// from the engine model row), forwards the client's tools, and streams the
// provider's tool calls back.
//
// This module has no HTTP/server dependency: it converts requests, calls the
// provider and emits the same block events the SSE builders already consume
// (see sse-format.mjs), so both protocols reuse one tested formatter.

import crypto from "node:crypto"
import { normalizeError } from "./sse-format.mjs"

const PROVIDER_TIMEOUT_MS = 600_000

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function num(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : Number.NaN
}

// Flattens text content: a string, an array of strings, or text blocks
// ({ type: "text" | "input_text", text }) as both protocols use them.
function textOf(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => {
      if (typeof part === "string") return part
      if (!isObject(part)) return ""
      if ((part.type === "text" || part.type === "input_text") && typeof part.text === "string") return part.text
      return ""
    })
    .join("")
}

// OpenAI messages may carry multimodal content parts. Text parts are merged
// into a string when possible; images stay structured for the provider.
function openAiContent(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts = []
  for (const part of content) {
    if (typeof part === "string") {
      parts.push({ type: "text", text: part })
      continue
    }
    if (!isObject(part)) continue
    if ((part.type === "text" || part.type === "input_text") && typeof part.text === "string") {
      parts.push({ type: "text", text: part.text })
    } else if (part.type === "image_url" && isObject(part.image_url) && part.image_url.url) {
      parts.push({ type: "image_url", image_url: part.image_url })
    }
  }
  if (parts.length === 0) return ""
  if (parts.every((part) => part.type === "text")) return parts.map((part) => part.text).join("")
  return parts
}

// Anthropic image block -> data URL (base64) or the URL itself.
function anthropicImageUrl(source) {
  if (!isObject(source)) return ""
  if (source.type === "url" && typeof source.url === "string" && source.url) return source.url
  if (source.type === "base64" && typeof source.data === "string" && source.data) {
    const media = typeof source.media_type === "string" && source.media_type ? source.media_type : "image/png"
    return `data:${media};base64,${source.data}`
  }
  return ""
}

// Anthropic tools ({ name, description, input_schema }) -> OpenAI functions.
function anthropicTools(tools) {
  if (!Array.isArray(tools)) return null
  const out = []
  for (const tool of tools) {
    if (!isObject(tool) || typeof tool.name !== "string" || !tool.name) continue
    out.push({
      type: "function",
      function: {
        name: tool.name,
        ...(typeof tool.description === "string" && tool.description ? { description: tool.description } : {}),
        parameters: isObject(tool.input_schema) ? tool.input_schema : { type: "object", properties: {} },
      },
    })
  }
  return out.length > 0 ? out : null
}

// auto -> auto, any -> required, tool -> pinned function, none -> none.
function anthropicToolChoice(choice) {
  if (!isObject(choice)) return undefined
  if (choice.type === "auto") return "auto"
  if (choice.type === "any") return "required"
  if (choice.type === "none") return "none"
  if (choice.type === "tool" && typeof choice.name === "string" && choice.name) {
    return { type: "function", function: { name: choice.name } }
  }
  return undefined
}

// The reasoning level requested by the caller. A ":variant" suffix on the
// model wins, the same rule agent mode uses; otherwise an explicit
// reasoning_effort field is passed through.
function variantEffort(target, variant) {
  if (!variant) return ""
  const found = (Array.isArray(target.variants) ? target.variants : []).find((v) => String(v?.id || "") === variant)
  const effort = found?.settings?.reasoningEffort
  return typeof effort === "string" ? effort : ""
}

function applyCommon(out, target, variant, fields) {
  const effort = variantEffort(target, variant) || (typeof fields.reasoningEffort === "string" ? fields.reasoningEffort : "")
  if (effort) out.reasoning_effort = effort
  if (Number.isFinite(fields.maxTokens) && fields.maxTokens > 0) out.max_tokens = Math.floor(fields.maxTokens)
  if (Number.isFinite(fields.temperature)) out.temperature = fields.temperature
  if (Number.isFinite(fields.topP)) out.top_p = fields.topP
  if (fields.stop) out.stop = fields.stop
  if (Number.isFinite(fields.presencePenalty)) out.presence_penalty = fields.presencePenalty
  if (Number.isFinite(fields.frequencyPenalty)) out.frequency_penalty = fields.frequencyPenalty
  if (Number.isFinite(fields.seed)) out.seed = fields.seed
  if (isObject(fields.responseFormat)) out.response_format = fields.responseFormat
  if (typeof fields.parallelToolCalls === "boolean") out.parallel_tool_calls = fields.parallelToolCalls
  return out
}

// Incoming OpenAI chat.completions request -> provider request. Everything
// the provider understands is forwarded; engine-only fields (agent, skills)
// never reach the provider.
export function openAiToProvider(body, target, variant = "") {
  const messages = []
  for (const raw of Array.isArray(body?.messages) ? body.messages : []) {
    if (!isObject(raw)) continue
    const role = String(raw.role || "user")
    if (role === "tool") {
      messages.push({ role: "tool", tool_call_id: String(raw.tool_call_id || ""), content: textOf(raw.content) })
      continue
    }
    if (role === "assistant") {
      const message = { role: "assistant", content: openAiContent(raw.content) }
      const calls = Array.isArray(raw.tool_calls) ? raw.tool_calls.filter(isObject) : []
      if (calls.length > 0) {
        message.tool_calls = calls.map((call) => ({
          id: String(call.id || `call_${crypto.randomBytes(6).toString("hex")}`),
          type: "function",
          function: {
            name: String(call?.function?.name || "tool"),
            arguments:
              typeof call?.function?.arguments === "string"
                ? call.function.arguments
                : JSON.stringify(call?.function?.arguments ?? {}),
          },
        }))
      }
      if (message.content === "" && !message.tool_calls) continue
      if (message.content === "" && message.tool_calls) message.content = null
      messages.push(message)
      continue
    }
    const mapped = role === "system" || role === "developer" ? "system" : "user"
    const content = openAiContent(raw.content)
    if (content === "" || (Array.isArray(content) && content.length === 0)) continue
    messages.push({ role: mapped, content })
  }

  const out = { model: target.modelID, messages }
  const tools = Array.isArray(body?.tools) ? body.tools.filter((t) => isObject(t) && t.function) : []
  if (tools.length > 0) out.tools = tools
  if (isObject(body?.tool_choice) || typeof body?.tool_choice === "string") out.tool_choice = body.tool_choice
  return applyCommon(out, target, variant, {
    reasoningEffort: body?.reasoning_effort,
    maxTokens: num(body?.max_completion_tokens ?? body?.max_tokens),
    temperature: num(body?.temperature),
    topP: num(body?.top_p),
    stop: typeof body?.stop === "string" || Array.isArray(body?.stop) ? body.stop : undefined,
    presencePenalty: num(body?.presence_penalty),
    frequencyPenalty: num(body?.frequency_penalty),
    seed: num(body?.seed),
    responseFormat: body?.response_format,
    parallelToolCalls: body?.parallel_tool_calls,
  })
}

// Incoming Anthropic Messages request -> provider (OpenAI chat) request.
// tool_use becomes assistant tool_calls, tool_result becomes a role:"tool"
// message, and tools/tool_choice are translated to their OpenAI equivalents.
export function anthropicToOpenAi(body, target, variant = "") {
  const messages = []
  const system = textOf(body?.system)
  if (system.trim()) messages.push({ role: "system", content: system })

  for (const raw of Array.isArray(body?.messages) ? body.messages : []) {
    if (!isObject(raw)) continue
    const role = String(raw.role || "user")
    const blocks = Array.isArray(raw.content)
      ? raw.content
      : [{ type: "text", text: typeof raw.content === "string" ? raw.content : "" }]

    if (role === "assistant") {
      const texts = []
      const calls = []
      for (const block of blocks) {
        if (!isObject(block)) continue
        if (block.type === "text" && typeof block.text === "string") {
          texts.push(block.text)
        } else if (block.type === "tool_use") {
          calls.push({
            id: String(block.id || `call_${crypto.randomBytes(6).toString("hex")}`),
            type: "function",
            function: {
              name: String(block.name || "tool"),
              arguments: JSON.stringify(isObject(block.input) ? block.input : {}),
            },
          })
        }
      }
      const message = { role: "assistant", content: texts.join("") || null }
      if (calls.length > 0) message.tool_calls = calls
      if (message.content === null && !message.tool_calls) continue
      messages.push(message)
      continue
    }

    const toolMessages = []
    const userParts = []
    for (const block of blocks) {
      if (!isObject(block)) continue
      if (block.type === "tool_result") {
        toolMessages.push({
          role: "tool",
          tool_call_id: String(block.tool_use_id || ""),
          content: textOf(block.content),
        })
      } else if (block.type === "text" && typeof block.text === "string" && block.text) {
        userParts.push({ type: "text", text: block.text })
      } else if (block.type === "image") {
        const url = anthropicImageUrl(block.source)
        if (url) userParts.push({ type: "image_url", image_url: { url } })
      }
    }
    messages.push(...toolMessages)
    if (userParts.length > 0) {
      const onlyText = userParts.every((part) => part.type === "text")
      messages.push({
        role: "user",
        content: onlyText ? userParts.map((part) => part.text).join("") : userParts,
      })
    }
  }

  const out = { model: target.modelID, messages }
  const tools = anthropicTools(body?.tools)
  if (tools) out.tools = tools
  const choice = anthropicToolChoice(body?.tool_choice)
  if (choice !== undefined) out.tool_choice = choice
  return applyCommon(out, target, variant, {
    maxTokens: num(body?.max_tokens),
    temperature: num(body?.temperature),
    topP: num(body?.top_p),
    stop: Array.isArray(body?.stop_sequences) && body.stop_sequences.length > 0 ? body.stop_sequences : undefined,
  })
}

function providerUrl(target) {
  return `${String(target.baseUrl || "").replace(/\/+$/, "")}/chat/completions`
}

function providerHeaders(target) {
  const headers = { "content-type": "application/json", accept: "text/event-stream" }
  if (target.apiKey) headers.authorization = `Bearer ${target.apiKey}`
  return headers
}

function providerErrorMessage(text) {
  const raw = String(text || "").trim()
  if (!raw) return ""
  try {
    const parsed = JSON.parse(raw)
    const error = parsed?.error
    if (typeof error === "string") return error
    if (error && typeof error.message === "string") return error.message
    if (typeof parsed?.message === "string") return parsed.message
  } catch {}
  return raw.slice(0, 500)
}

function normalizeUsage(usage) {
  if (!isObject(usage)) return null
  const prompt = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0
  const completion = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0
  const total = Number(usage.total_tokens) || prompt + completion
  if (!prompt && !completion && !total) return null
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total }
}

function toolEntry(state, index, id) {
  let tool = state.tools.get(index)
  if (!tool) {
    tool = {
      id: String(id || `call_${crypto.randomBytes(6).toString("hex")}`),
      explicit: Boolean(id),
      name: "",
      args: "",
      emitted: false,
    }
    state.tools.set(index, tool)
  } else if (!tool.explicit && id && !tool.emitted) {
    // Some providers send the id one chunk late; only adopt it before any
    // event has used the generated id, otherwise the tool block would split.
    tool.id = String(id)
    tool.explicit = true
  }
  return tool
}

function applyDelta(state, delta, onEvent) {
  if (!isObject(delta)) return
  if (typeof delta.content === "string" && delta.content) {
    state.text += delta.content
    onEvent?.({ kind: "delta", block: "text", text: delta.content })
  }
  const reasoning =
    typeof delta.reasoning_content === "string"
      ? delta.reasoning_content
      : typeof delta.reasoning === "string"
        ? delta.reasoning
        : ""
  if (reasoning) {
    state.reasoning += reasoning
    onEvent?.({ kind: "delta", block: "reasoning", text: reasoning })
  }
  const calls = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
  for (const call of calls) {
    if (!isObject(call)) continue
    const index = Number.isInteger(call.index) ? call.index : 0
    const tool = toolEntry(state, index, call.id)
    const name = typeof call?.function?.name === "string" ? call.function.name : ""
    if (name) {
      if (!tool.name) tool.name = name
      else if (name !== tool.name && !tool.name.endsWith(name)) tool.name += name
    }
    const args = typeof call?.function?.arguments === "string" ? call.function.arguments : ""
    if (args) {
      tool.args += args
      tool.emitted = true
      onEvent?.({ kind: "tool_args", id: tool.id, name: tool.name || "tool", delta: args })
    }
  }
}

// Non-streaming providers (or ones that ignore stream:true) answer with one
// JSON completion; turn its message into the same deltas the stream produces.
function applyMessage(state, message, onEvent) {
  if (!isObject(message)) return
  if (typeof message.content === "string" && message.content) {
    state.text += message.content
    onEvent?.({ kind: "delta", block: "text", text: message.content })
  }
  const reasoning =
    typeof message.reasoning_content === "string"
      ? message.reasoning_content
      : typeof message.reasoning === "string"
        ? message.reasoning
        : ""
  if (reasoning) {
    state.reasoning += reasoning
    onEvent?.({ kind: "delta", block: "reasoning", text: reasoning })
  }
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
  calls.forEach((call, index) => {
    if (!isObject(call)) return
    const tool = toolEntry(state, index, call.id)
    tool.name = String(call?.function?.name || tool.name || "tool")
    const args =
      typeof call?.function?.arguments === "string"
        ? call.function.arguments
        : JSON.stringify(call?.function?.arguments ?? {})
    tool.args = args
    if (args) onEvent?.({ kind: "tool_args", id: tool.id, name: tool.name, delta: args })
  })
}

function finishState(state, onEvent) {
  const toolCalls = []
  for (const tool of state.tools.values()) {
    if (!tool.name) continue
    const argumentsText = tool.args || "{}"
    toolCalls.push({ id: tool.id, name: tool.name, arguments: argumentsText })
    let input = {}
    try {
      input = argumentsText ? JSON.parse(argumentsText) : {}
    } catch {
      input = argumentsText
    }
    onEvent?.({ kind: "tool_called", id: tool.id, name: tool.name, input })
  }
  return {
    text: state.text,
    reasoning: state.reasoning,
    toolCalls,
    usage: normalizeUsage(state.usage),
    finish: state.finish,
  }
}

async function readProviderStream(body, onChunk) {
  if (!body) {
    const err = new Error("provider returned no body")
    err.normalized = normalizeError(502, err.message)
    throw err
  }
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      for (;;) {
        const match = buf.match(/\r?\n\r?\n/)
        if (!match || match.index === undefined) break
        const raw = buf.slice(0, match.index)
        buf = buf.slice(match.index + match[0].length)
        const data = raw
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n")
        if (!data || data === "[DONE]") continue
        let chunk
        try {
          chunk = JSON.parse(data)
        } catch {
          continue
        }
        onChunk(chunk)
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

// Calls the provider's chat/completions endpoint. The provider is always
// streamed (one code path for both client modes); onEvent receives the block
// events the SSE builders consume, and the returned object is the aggregate
// a non-streaming client needs. Provider errors carry `err.normalized`.
//
// onOpen runs once, right after the provider accepted the request and before
// any byte is read. A streaming caller commits its SSE headers there, so a
// rejected request (429, 401, 5xx) can still answer with the provider's real
// HTTP status instead of a 200 stream that carries the error inside.
export async function callProvider({ target, request, signal, onEvent, onOpen }) {
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  signal?.addEventListener("abort", onAbort, { once: true })
  if (signal?.aborted) controller.abort()
  const timeout = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS)
  const state = { text: "", reasoning: "", tools: new Map(), usage: null, finish: "" }
  try {
    const res = await fetch(providerUrl(target), {
      method: "POST",
      headers: providerHeaders(target),
      body: JSON.stringify({ ...request, stream: true, stream_options: { include_usage: true } }),
      signal: controller.signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => "")
      const message = providerErrorMessage(text) || `provider failed (HTTP ${res.status})`
      const normalized = normalizeError(res.status, message)
      const err = new Error(normalized.message)
      err.normalized = normalized
      throw err
    }
    onOpen?.()
    const type = String(res.headers.get("content-type") || "").toLowerCase()
    if (type.includes("application/json")) {
      const body = await res.json().catch(() => null)
      const choice = Array.isArray(body?.choices) ? body.choices[0] : null
      if (!choice) {
        const normalized = normalizeError(502, "provider returned no choices")
        const err = new Error(normalized.message)
        err.normalized = normalized
        throw err
      }
      applyMessage(state, choice.message, onEvent)
      state.finish = String(choice.finish_reason || "")
      if (body?.usage) state.usage = body.usage
    } else {
      await readProviderStream(res.body, (chunk) => {
        if (chunk?.usage) state.usage = chunk.usage
        const choice = Array.isArray(chunk?.choices) ? chunk.choices[0] : null
        if (!choice) return
        applyDelta(state, choice.delta, onEvent)
        if (choice.finish_reason) state.finish = String(choice.finish_reason)
      })
    }
    return finishState(state, onEvent)
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener("abort", onAbort)
  }
}

// Skills are an engine feature (the panel's skill chips). In harness mode the
// engine is not in the loop, so the skills' instructions are read from
// /api/skill and injected as a leading system message instead of being
// dropped. An unknown id is named in the message rather than silently ignored.
export function applySkillsToRequest(request, rows, ids) {
  if (!Array.isArray(ids) || ids.length === 0) return request
  const byId = new Map(
    (Array.isArray(rows) ? rows : []).filter(isObject).map((skill) => [String(skill.id || ""), skill]),
  )
  const blocks = []
  const missing = []
  for (const id of ids) {
    const skill = byId.get(String(id))
    const content = typeof skill?.content === "string" ? skill.content.trim() : ""
    if (!content) {
      missing.push(String(id))
      continue
    }
    blocks.push(
      `## Skill: ${skill.name || skill.id}\n${skill.description ? `${String(skill.description).trim()}\n\n` : ""}${content}`,
    )
  }
  if (blocks.length === 0 && missing.length === 0) return request
  const parts = ["The following skills are active for this request:"]
  if (blocks.length > 0) parts.push(blocks.join("\n\n"))
  if (missing.length > 0) parts.push(`Skill(s) not found and skipped: ${missing.join(", ")}.`)
  return {
    ...request,
    messages: [{ role: "system", content: parts.join("\n\n") }, ...(Array.isArray(request.messages) ? request.messages : [])],
  }
}

export function openAiFinishReason(finish, hasTools) {
  if (hasTools) return "tool_calls"
  const value = String(finish || "")
  if (value === "length") return "length"
  if (value === "content_filter") return "content_filter"
  return "stop"
}

export function anthropicStopReason(finish, hasTools) {
  if (hasTools) return "tool_use"
  const value = String(finish || "")
  if (value === "length") return "max_tokens"
  return "end_turn"
}

export const HARNESS_SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache, no-transform",
  connection: "keep-alive",
  "x-accel-buffering": "no",
}

export const HARNESS_OPEN_GRACE_MS = 15_000

// Commits a streaming harness response: SSE headers, heartbeat and the
// protocol's opening event from `builder.start()`.
//
// A streaming client must not be answered before the provider has said yes,
// otherwise a rejected request becomes a 200 stream with the error inside and
// the client's own retry logic never sees the real status. So the response is
// committed when the provider accepts (`open`, passed as callProvider's
// onOpen). If the provider stays silent longer than the grace window the
// stream is committed anyway and a later error travels in-band, so a slow
// provider never leaves the client without bytes.
export function harnessStreamOpener(res, builder, { graceMs = HARNESS_OPEN_GRACE_MS, heartbeatMs = 15_000 } = {}) {
  let started = false
  let heartbeat = null
  let timer = null
  const onAbort = () => {
    clearInterval(heartbeat)
    if (!res.writableEnded) res.end()
  }
  const open = () => {
    if (started) return
    started = true
    clearTimeout(timer)
    res.writeHead(200, HARNESS_SSE_HEADERS)
    res.flushHeaders?.()
    res.socket?.setNoDelay?.(true)
    heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(": keep-alive\n\n")
    }, heartbeatMs)
    res.on("close", onAbort)
    builder.start()
  }
  timer = setTimeout(open, graceMs)
  return {
    open,
    get started() {
      return started
    },
    // Always called when the request is over, whichever way it ended.
    close() {
      clearTimeout(timer)
      clearInterval(heartbeat)
      res.removeListener("close", onAbort)
      if (started && !res.writableEnded) res.end()
    },
  }
}
