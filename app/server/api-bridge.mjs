// The API bridge: lets another harness (ZCode, Claude Code, Cursor, Cline,
// Roo Code, Aider, Open WebUI, curl) talk to the models configured in this
// panel through the engine that the panel already runs.
//
// Layering:
//   input adapter   ->  normalises an OpenAI or Anthropic request into a
//                       { system, prompt, model, agent } turn
//   engine runner   ->  one engine session per call, fed by the engine's SSE
//                       event stream (reasoning / text / tool blocks in order)
//   output formatter ->  OpenAI chat.completion(.chunk) or Anthropic Messages
//                       SSE/JSON, with one block open at a time
//
// The SSE state machine lives in sse-format.mjs so it can be unit tested
// without an engine.

import crypto from "node:crypto"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  FLUSH_INTERVAL_MS,
  freshIds,
  isAbortSignalError,
  makeAnthropicBuilder,
  makeOpenAiBuilder,
  normalizeError,
  sniffReasoningMode,
  stripThinkTag,
} from "./sse-format.mjs"

const STORE_NAME = "api-bridge.json"

export function bridgeStorePath(appRoot) {
  return path.join(appRoot, "data", STORE_NAME)
}

function randomKey() {
  return "ock-" + crypto.randomBytes(24).toString("base64url")
}

function cleanState(raw) {
  const src = raw && typeof raw === "object" ? raw : {}
  const key = typeof src.key === "string" && src.key.trim() ? src.key.trim() : randomKey()
  return {
    version: 1,
    enabled: src.enabled === true,
    key,
    updatedAt: Number(src.updatedAt) || 0,
  }
}

export async function readBridgeState(appRoot) {
  const file = bridgeStorePath(appRoot)
  let text = ""
  try {
    text = await fsp.readFile(file, "utf8")
  } catch {}
  let raw = null
  try {
    raw = text ? JSON.parse(text) : null
  } catch {}
  const state = cleanState(raw)
  if (!raw || raw.key !== state.key) await writeBridgeState(appRoot, state)
  return state
}

export async function writeBridgeState(appRoot, state) {
  const file = bridgeStorePath(appRoot)
  const next = cleanState({ ...state, updatedAt: Date.now() })
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  await fsp.writeFile(tmp, JSON.stringify(next, null, 2) + "\n", "utf8")
  await fsp.rename(tmp, file)
  return next
}

export async function updateBridgeState(appRoot, patch) {
  const current = await readBridgeState(appRoot)
  const next = {
    ...current,
    enabled: typeof patch?.enabled === "boolean" ? patch.enabled : current.enabled,
  }
  if (patch?.rotate === true) next.key = randomKey()
  return writeBridgeState(appRoot, next)
}

export function publicBridgeState(state, origin) {
  return {
    enabled: state.enabled,
    key: state.key,
    baseUrl: `${origin}/v1`,
    modelsUrl: `${origin}/v1/models`,
    chatUrl: `${origin}/v1/chat/completions`,
    messagesUrl: `${origin}/v1/messages`,
    healthUrl: `${origin}/health`,
  }
}

function bearer(req) {
  const raw = String(req.headers.authorization ?? "")
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim())
  return match ? match[1].trim() : ""
}

export function bridgeAuthorized(req, state) {
  const token = bearer(req) || String(req.headers["x-api-key"] ?? "").trim()
  if (!token || !state?.key) return false
  const a = Buffer.from(token)
  const b = Buffer.from(state.key)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

function engineHeaders(auth) {
  return { ...auth, "content-type": "application/json" }
}

async function engineJson(url, auth, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { ...engineHeaders(auth), ...(options.headers ?? {}) },
    signal: options.signal ?? AbortSignal.timeout(120_000),
  })
  const text = await res.text()
  let body = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {}
  return { ok: res.ok, status: res.status, body, text }
}

export async function listBridgeModels(endpoint, auth) {
  const res = await engineJson(`${endpoint}/api/model`, auth, { method: "GET" })
  if (!res.ok) throw new Error(`engine model list failed (HTTP ${res.status})`)
  const rows = res.body?.data ?? res.body ?? []
  return (Array.isArray(rows) ? rows : [])
    .filter((m) => m?.id && m?.providerID)
    .map((m) => ({
      id: `${m.providerID}/${m.id}`,
      object: "model",
      created: 0,
      owned_by: m.providerID,
      name: m.name || m.id,
      // The engine offers reasoning levels (low/high/max) as variants. Clients
      // can request one by suffixing the model id with ":<variant>".
      ...(Array.isArray(m.variants) && m.variants.length
        ? { variants: m.variants.map((v) => v.id).filter(Boolean) }
        : {}),
    }))
}

// The raw engine model rows, with settings (baseURL, apiKey), package and
// variants. Harness mode calls the provider directly, so it needs these.
export async function listRawModels(endpoint, auth) {
  const res = await engineJson(`${endpoint}/api/model`, auth, { method: "GET" })
  if (!res.ok) throw new Error(`engine model list failed (HTTP ${res.status})`)
  const rows = res.body?.data ?? res.body ?? []
  return Array.isArray(rows) ? rows : []
}

// Skills exposed by the engine (/api/skill), with their content. Harness mode
// injects their instructions directly because the engine is not in the loop.
export async function listEngineSkills(endpoint, auth) {
  const res = await engineJson(`${endpoint}/api/skill`, auth, { method: "GET" })
  if (!res.ok) return []
  const rows = res.body?.data ?? res.body ?? []
  return Array.isArray(rows) ? rows : []
}

// Turns one engine model row into what a direct OpenAI-compatible call needs.
// Returns null when the row carries no usable endpoint (no baseURL or apiKey).
export function providerTarget(raw) {
  if (!raw || typeof raw !== "object") return null
  const settings = raw.settings || {}
  const baseUrl = String(settings.baseURL || settings.baseUrl || "").trim().replace(/\/+$/, "")
  const apiKey = String(settings.apiKey || "").trim()
  if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) return null
  const pkg = String(raw.package || "")
  // The engine's openai-compatible family (chat/completions). Responses-API
  // packages are not spoken here: fall back to the engine path for them.
  const compatible = pkg.includes("openai-compatible") && !pkg.includes("responses")
  if (!compatible) return null
  return {
    id: String(raw.id),
    providerID: String(raw.providerID || ""),
    modelID: String(raw.modelID || raw.id),
    name: String(raw.name || raw.id),
    baseUrl,
    apiKey,
    variants: Array.isArray(raw.variants) ? raw.variants : [],
    compatibility: raw.compatibility || {},
  }
}

// Accepts the full id ("opencode/deepseek-v4.1-flash-free"), the bare id
// ("deepseek-v4.1-flash-free"), a display name ("DeepSeek V4.1 Flash 1214
// Free"), and an optional ":variant" suffix on any of them. Returns the
// canonical "provider/id" plus the variant, or null.
function resolveModel(models, wanted) {
  const value = String(wanted || "").trim()
  if (!value) return null
  let base = value
  let variant = ""
  const colon = value.lastIndexOf(":")
  if (colon > 0) {
    const maybe = value.slice(colon + 1).trim()
    const head = value.slice(0, colon).trim()
    const headModel = models.find((m) => m.id === head || m.id.split("/").slice(1).join("/") === head)
    if (headModel && Array.isArray(headModel.variants) && headModel.variants.includes(maybe)) {
      base = head
      variant = maybe
    }
  }
  const lower = base.toLowerCase()
  const direct = models.find((m) => m.id === base)
  if (direct) return { id: direct.id, variant }
  const byId = models.find((m) => m.id.split("/").slice(1).join("/") === base)
  if (byId) return { id: byId.id, variant }
  const byName = models.find((m) => String(m.name || "").toLowerCase() === lower)
  if (byName) return { id: byName.id, variant }
  const loose = models.find((m) => String(m.name || "").toLowerCase().includes(lower) || m.id.toLowerCase().includes(lower))
  return loose ? { id: loose.id, variant } : null
}

function flattenContent(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => {
      if (typeof part === "string") return part
      if (!part || typeof part !== "object") return ""
      if (part.type === "text" && typeof part.text === "string") return part.text
      return ""
    })
    .join("")
}

// Chat messages become one prompt text. System/developer messages are kept
// apart so the engine receives them first, the way the panel's own harness
// instruction is seeded.
export function messagesToPrompt(messages) {
  const list = Array.isArray(messages) ? messages : []
  const system = []
  const parts = []
  for (const message of list) {
    const role = String(message?.role || "user")
    const text = flattenContent(message?.content).trim()
    if (!text) continue
    if (role === "system" || role === "developer") system.push(text)
    else if (role === "assistant") parts.push(`Assistant: ${text}`)
    else parts.push(text)
  }
  const prompt = parts.join("\n\n").trim()
  return system.length > 0 ? `${system.join("\n\n")}\n\n${prompt}`.trim() : prompt
}

// The engine's /message list is newest-first (idle, latest assistant, earlier
// assistant, user). A tool-using turn has several assistant messages: the
// tool-call message and the final answer. Pick the newest assistant by
// time.created so callers always read the final answer, not the tool call.
function finalAssistant(messages) {
  const list = Array.isArray(messages) ? messages : []
  const assistant = list.filter((m) => m?.type === "assistant")
  if (assistant.length === 0) return null
  let best = assistant[0]
  let bestAt = Number(assistant[0]?.time?.created || 0)
  for (const m of assistant.slice(1)) {
    const at = Number(m?.time?.created || 0)
    if (at > bestAt) {
      best = m
      bestAt = at
    }
  }
  return best
}

function assistantText(messages) {
  const last = finalAssistant(messages)
  if (!last) return ""
  return (last.content ?? [])
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("")
}

function assistantReasoning(messages) {
  const last = finalAssistant(messages)
  if (!last) return ""
  return (last.content ?? [])
    .filter((part) => part?.type === "reasoning" && typeof part.text === "string")
    .map((part) => part.text)
    .join("")
}

function assistantToolCalls(messages) {
  const last = finalAssistant(messages)
  if (!last) return []
  return (last.content ?? [])
    .filter((part) => part?.type === "tool")
    .map((part) => ({
      id: String(part.id || part.callId || `call_${part.name || "tool"}`),
      name: String(part.name || "tool"),
      arguments: JSON.stringify(part.state?.input ?? part.input ?? {}),
    }))
}

function assistantError(messages) {
  const last = finalAssistant(messages)
  const error = last?.error
  if (!error) return null
  const message = String(error.message || error.type || "the model returned an error")
  const status = Number(error.status || 0)
  const retry = Number(error.retryAfterMs || 0)
  return normalizeError(status || 502, message, retry)
}

function usedModel(messages) {
  const last = finalAssistant(messages)
  const model = last?.model
  if (!model?.providerID || !model?.id) return ""
  return `${model.providerID}/${model.id}`
}

function lastUsage(messages) {
  const last = finalAssistant(messages)
  const tokens = last?.tokens
  if (!tokens) return null
  const prompt = Number(tokens.input || 0) + Number(tokens.cache?.read || 0)
  const completion = Number(tokens.output || 0) + Number(tokens.reasoning || 0)
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
  }
}

async function deleteSession(endpoint, auth, sessionId) {
  try {
    await fetch(`${endpoint}/api/session/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
      headers: { ...auth },
      signal: AbortSignal.timeout(8000),
    })
  } catch {}
}

async function interruptSession(endpoint, auth, sessionId) {
  try {
    await fetch(`${endpoint}/api/session/${encodeURIComponent(sessionId)}/interrupt`, {
      method: "POST",
      headers: engineHeaders(auth),
      body: "{}",
      signal: AbortSignal.timeout(4000),
    })
  } catch {}
}

// Reads the engine's SSE stream until the session execution ends and emits
// blocks (reasoning / text / tool) in the order the engine produced them.
async function streamEngineEvents({ endpoint, auth, sessionId, signal, onBlock }) {
  const merged = new AbortController()
  const onAbort = () => merged.abort()
  signal?.addEventListener("abort", onAbort, { once: true })
  if (signal?.aborted) merged.abort()
  const res = await fetch(`${endpoint}/api/event`, {
    headers: { ...auth, accept: "text/event-stream" },
    signal: merged.signal,
  })
  if (!res.ok || !res.body) {
    signal?.removeEventListener("abort", onAbort)
    throw new Error(`engine events failed (HTTP ${res.status})`)
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  let done = false
  const open = new Map()
  const emit = (event) => onBlock(event)
  try {
    while (!done) {
      const { done: eof, value } = await reader.read()
      if (eof) break
      buf += decoder.decode(value, { stream: true })
      for (;;) {
        const match = buf.match(/\r?\n\r?\n/)
        if (!match || match.index === undefined) break
        const raw = buf.slice(0, match.index)
        buf = buf.slice(match.index + match[0].length)
        const dataLine = raw
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n")
        if (!dataLine) continue
        let ev
        try {
          ev = JSON.parse(dataLine)
        } catch {
          continue
        }
        const d = ev.data ?? {}
        if (d.sessionID !== sessionId) continue
        const type = String(ev.type ?? "")
        // Blocks are per assistant message and per ordinal: a turn with tool
        // calls has several assistant messages (one per step), each starting
        // its own text/reasoning ordinal at 0.
        const stepId = String(d.assistantMessageID ?? d.messageID ?? "")
        if (type === "session.text.started" || type === "session.text.delta" || type === "session.text.ended") {
          const key = `text:${stepId}:${d.ordinal ?? 0}`
          if (type === "session.text.started") {
            open.set(key, { type: "text", text: "" })
            emit({ kind: "start", block: "text" })
          } else if (type === "session.text.delta") {
            if (!open.has(key)) {
              open.set(key, { type: "text", text: "" })
              emit({ kind: "start", block: "text" })
            }
            const delta = String(d.delta ?? "")
            open.get(key).text += delta
            if (delta) emit({ kind: "delta", block: "text", text: delta })
          } else {
            if (!open.has(key)) {
              open.set(key, { type: "text", text: "" })
              emit({ kind: "start", block: "text" })
            }
            const streamed = open.get(key).text
            if (streamed.length === 0 && typeof d.text === "string" && d.text.length > 0) {
              emit({ kind: "delta", block: "text", text: d.text })
            }
            emit({ kind: "end", block: "text" })
            open.delete(key)
          }
        } else if (
          type === "session.reasoning.started" ||
          type === "session.reasoning.delta" ||
          type === "session.reasoning.ended"
        ) {
          const key = `reasoning:${stepId}:${d.ordinal ?? 0}`
          if (type === "session.reasoning.started") {
            open.set(key, { type: "reasoning", text: "" })
            emit({ kind: "start", block: "reasoning" })
          } else if (type === "session.reasoning.delta") {
            if (!open.has(key)) {
              open.set(key, { type: "reasoning", text: "" })
              emit({ kind: "start", block: "reasoning" })
            }
            const delta = String(d.delta ?? "")
            open.get(key).text += delta
            if (delta) emit({ kind: "delta", block: "reasoning", text: delta })
          } else {
            if (!open.has(key)) {
              open.set(key, { type: "reasoning", text: "" })
              emit({ kind: "start", block: "reasoning" })
            }
            const streamed = open.get(key).text
            if (streamed.length === 0 && typeof d.text === "string" && d.text.length > 0) {
              emit({ kind: "delta", block: "reasoning", text: d.text })
            }
            emit({ kind: "end", block: "reasoning" })
            open.delete(key)
          }
        } else if (
          // The engine's own tools (files, shell, ...) are internal to its agent
          // loop: the turn already continues after them and ends with the final
          // answer. They are NOT tool calls for the API client: forwarding them
          // made clients call a tool they do not have and retry in a loop.
          type === "session.tool.input.delta" ||
          type === "session.tool.input.ended" ||
          type === "session.tool.called" ||
          type === "session.tool.success" ||
          type === "session.tool.failed"
        ) {
          // internal only: swallowed on purpose
        } else if (
          type === "session.execution.succeeded" ||
          type === "session.execution.failed" ||
          type === "session.execution.interrupted"
        ) {
          done = true
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
    signal?.removeEventListener("abort", onAbort)
  }
  return done
}

// Engine session runner: create one session per API call, prompt it and
// stream the event blocks out. Returns the final message snapshot for usage,
// model and error, and closes the session in `finally` even on abort.
export async function runCompletion({
  endpoint,
  auth,
  workspace,
  model,
  variant = "",
  prompt,
  agent,
  skills = [],
  onBlock,
  signal,
  timeoutMs = 600_000,
}) {
  const created = await engineJson(`${endpoint}/api/session`, auth, {
    method: "POST",
    body: JSON.stringify({ location: { directory: workspace } }),
    signal: signal ?? AbortSignal.timeout(30_000),
  })
  if (!created.ok) throw new Error(`engine session failed (HTTP ${created.status})`)
  const sessionId = created.body?.data?.id ?? created.body?.id
  if (!sessionId) throw new Error("engine returned no session id")

  // The engine ignores a model or an agent passed in the prompt body and uses
  // the session's own values (its defaults). Both have to be set on the
  // session first, through POST /api/session/{id}/model and /agent, and then
  // the prompt runs on them.
  if (model) {
    const [providerID, ...rest] = model.split("/")
    const chosen = { providerID, id: rest.join("/") }
    if (variant) chosen.variant = variant
    const setModel = await engineJson(`${endpoint}/api/session/${encodeURIComponent(sessionId)}/model`, auth, {
      method: "POST",
      body: JSON.stringify({ model: chosen }),
      signal: signal ?? AbortSignal.timeout(15_000),
    })
    if (!setModel.ok) throw new Error(`engine model set failed (HTTP ${setModel.status})`)
  }
  if (agent) {
    const setAgent = await engineJson(`${endpoint}/api/session/${encodeURIComponent(sessionId)}/agent`, auth, {
      method: "POST",
      body: JSON.stringify({ agent }),
      signal: signal ?? AbortSignal.timeout(15_000),
    })
    if (!setAgent.ok) throw new Error(`engine agent set failed (HTTP ${setAgent.status})`)
  }

  const promptBody = { text: prompt }
  if (Array.isArray(skills) && skills.length > 0) {
    // Same shape as the panel composer sends when a skill chip is attached.
    promptBody.skills = skills.map((id) => ({ id: String(id) }))
  }

  let aborted = false
  const abortHandler = () => {
    aborted = true
    void interruptSession(endpoint, auth, sessionId)
  }
  signal?.addEventListener("abort", abortHandler, { once: true })

  try {
    const sent = await engineJson(`${endpoint}/api/session/${encodeURIComponent(sessionId)}/prompt`, auth, {
      method: "POST",
      body: JSON.stringify(promptBody),
      signal: signal ?? AbortSignal.timeout(60_000),
    })
    if (!sent.ok) throw new Error(`engine prompt failed (HTTP ${sent.status})`)

    const waitAbort = new AbortController()
    const timeout = setTimeout(() => waitAbort.abort(), timeoutMs)
    const relay = () => waitAbort.abort()
    signal?.addEventListener("abort", relay, { once: true })
    try {
      await streamEngineEvents({ endpoint, auth, sessionId, signal: waitAbort.signal, onBlock })
    } catch (err) {
      if (!aborted && !signal?.aborted) throw err
    } finally {
      clearTimeout(timeout)
      signal?.removeEventListener("abort", relay)
    }

    const messages = await engineJson(`${endpoint}/api/session/${encodeURIComponent(sessionId)}/message`, auth, {
      method: "GET",
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null)
    const rows = messages?.body?.data ?? messages?.body ?? []
    return {
      text: assistantText(rows),
      reasoning: assistantReasoning(rows),
      toolCalls: assistantToolCalls(rows),
      usage: lastUsage(rows),
      model: usedModel(rows) || model,
      error: assistantError(rows),
      aborted,
      sessionId,
    }
  } finally {
    signal?.removeEventListener("abort", abortHandler)
    await deleteSession(endpoint, auth, sessionId)
  }
}

export function defaultWorkspace(workdir) {
  return workdir || os.homedir()
}

export function openAiError(message, type = "invalid_request_error", code = null) {
  return { error: { message, type, code } }
}

export function anthropicError(message, type = "invalid_request_error", code = null) {
  return { type: "error", error: { type, message, ...(code ? { code } : {}) } }
}

// Reads the reasoning format requested by the caller: an explicit env var
// REASONING_FORMAT=field|tag, a model suffix ":think-tag", or the default
// "field" (reasoning_content).
export function reasoningFormat(modelValue, envValue = process.env.REASONING_FORMAT) {
  const raw = String(modelValue || "")
  const m = raw.match(/^(.*):think-tag$/i)
  if (m) return { model: m[1], format: "tag" }
  const m2 = raw.match(/^(.*):think-field$/i)
  if (m2) return { model: m2[1], format: "field" }
  return { model: raw, format: String(envValue || "field").toLowerCase() === "tag" ? "tag" : "field" }
}

// Skills attached to a request, like the skill chips in the panel composer.
// Accepted as an array of ids (strings) or objects: ["opencode"] or
// [{ id: "opencode" }] (and the same under "skillIds").
function requestSkills(body) {
  const raw = Array.isArray(body?.skills) ? body.skills : Array.isArray(body?.skillIds) ? body.skillIds : []
  const ids = []
  for (const item of raw) {
    const id = typeof item === "string" ? item.trim() : item && typeof item === "object" && typeof item.id === "string" ? item.id.trim() : ""
    if (id && !ids.includes(id)) ids.push(id)
  }
  return ids
}

// OpenAI request -> normalised turn.
export function adapterOpenAi(body) {
  const { model, format } = reasoningFormat(body?.model)
  return {
    protocol: "openai",
    model: model || "",
    reasoning: format,
    stream: body?.stream === true,
    includeUsage: body?.stream_options?.include_usage === true || body?.stream_options?.include_usage === 1,
    prompt: messagesToPrompt(body?.messages),
    agent: typeof body?.agent === "string" && body.agent.trim() ? body.agent.trim() : undefined,
    // OpenAI "reasoning_effort" (low/medium/high) maps to an engine variant
    // when the chosen model has one by that name.
    effort: typeof body?.reasoning_effort === "string" ? body.reasoning_effort.trim() : "",
    skills: requestSkills(body),
  }
}

// Anthropic Messages request -> normalised turn.
export function adapterAnthropic(body) {
  const { model, format } = reasoningFormat(body?.model)
  const system =
    typeof body?.system === "string"
      ? body.system
      : Array.isArray(body?.system)
        ? body.system.map((p) => (p?.type === "text" && typeof p.text === "string" ? p.text : "")).join("\n")
        : ""
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const parts = []
  for (const message of messages) {
    const role = String(message?.role || "user")
    const text = flattenContent(message?.content).trim()
    if (!text) continue
    if (role === "assistant") parts.push(`Assistant: ${text}`)
    else parts.push(text)
  }
  const promptParts = [...(system.trim() ? [system.trim()] : []), ...parts]
  return {
    protocol: "anthropic",
    model: model || "",
    reasoning: format,
    stream: body?.stream === true,
    maxTokens: Number(body?.max_tokens || 0) || undefined,
    prompt: promptParts.join("\n\n").trim(),
    agent: typeof body?.agent === "string" && body.agent.trim() ? body.agent.trim() : undefined,
    skills: requestSkills(body),
  }
}

export {
  resolveModel,
  freshIds,
  makeOpenAiBuilder,
  makeAnthropicBuilder,
  normalizeError,
  sniffReasoningMode,
  stripThinkTag,
  isAbortSignalError,
  FLUSH_INTERVAL_MS,
}
