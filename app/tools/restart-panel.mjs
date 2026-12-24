// Restarts the panel server in place, without touching the OpenCode engine.
//
// The old process closes its listener, spawns this helper, then exits. The
// helper waits for the old PID to disappear (so the port is free), starts
// server.mjs again with the same arguments, and waits until the new instance
// answers /__ping.
//
// The engine watchdog belongs to the old panel and would kill the engine as
// soon as that PID disappears, so it has to be stopped before the old process
// exits. The new panel starts its own watchdog.
//
// Usage: node tools/restart-panel.mjs <oldPid> <url> [...serverArgs]
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const oldPid = Number(process.argv[2])
const startUrl = process.argv[3] || "http://127.0.0.1:5178"
const extraArgs = process.argv.slice(4).filter((arg) => arg !== "--open")

const logFile = path.join(os.tmpdir(), "opencode-chat-restart.log")

function log(message) {
  try {
    fs.appendFileSync(logFile, `${new Date().toISOString()} ${message}\n`)
  } catch {}
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === "EPERM"
  }
}

// The watchdog is spawned with the panel PID as its first argument, so it can
// be found in /proc without any extra bookkeeping.
function stopOldWatchdog() {
  if (process.platform !== "linux") return
  let entries = []
  try {
    entries = fs.readdirSync("/proc")
  } catch {
    return
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    if (Number(entry) === process.pid) continue
    let argv = []
    try {
      const raw = fs.readFileSync(`/proc/${entry}/cmdline`, "utf8")
      argv = raw.split("\0").filter(Boolean)
    } catch {
      continue
    }
    const script = argv.find((arg) => arg.endsWith("service-watchdog.mjs"))
    if (!script) continue
    if (argv[argv.indexOf(script) + 1] !== String(oldPid)) continue
    try {
      process.kill(Number(entry), "SIGTERM")
    } catch {}
  }
}

async function healthy(target) {
  try {
    const res = await fetch(`${target}/__ping`, { signal: AbortSignal.timeout(1200) })
    if (!res.ok) return false
    const body = await res.json().catch(() => null)
    return body?.app === "opencode-chat"
  } catch {
    return false
  }
}

let basePort = 5178
try {
  basePort = Number(new URL(startUrl).port || 5178)
} catch {}

const waitUntil = Date.now() + 20_000
while (alive(oldPid) && Date.now() < waitUntil) {
  stopOldWatchdog()
  await sleep(120)
}
stopOldWatchdog()
log(`old panel ${oldPid} is gone; starting a new one`)

const serverLog = path.join(os.tmpdir(), "opencode-chat-server.log")
let serverLogFd = "ignore"
try {
  serverLogFd = fs.openSync(serverLog, "a")
  fs.appendFileSync(serverLog, `\n--- restart ${new Date().toISOString()} ---\n`)
} catch {
  serverLogFd = "ignore"
}

const child = spawn(process.execPath, [path.join(root, "server", "server.mjs"), ...extraArgs], {
  cwd: root,
  detached: true,
  windowsHide: true,
  stdio: ["ignore", serverLogFd, serverLogFd],
  env: (() => {
    const next = { ...process.env, PORT: String(basePort) }
    delete next.OPENCODE_CHAT_STATUS_FILE
    return next
  })(),
})
child.on("error", (err) => log(`spawn failed: ${err?.message ?? err}`))
child.unref()

const candidates = [startUrl]
for (let offset = 0; offset <= 5; offset++) candidates.push(`http://127.0.0.1:${basePort + offset}`)

const deadline = Date.now() + 90_000
while (Date.now() < deadline) {
  await sleep(300)
  for (const target of candidates) {
    if (await healthy(target)) {
      log(`panel is back at ${target}`)
      process.exit(0)
    }
  }
}
log("panel did not answer /__ping in time")
process.exit(1)
