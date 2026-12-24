// Builds the small, clean source archives that are attached to a GitHub release.
//
// Two platform archives are produced, one per launcher, so a download is never
// larger than the platform it targets:
//
//   opencode-chat-v<version>-windows.zip  → "Start OpenCode Chat.cmd" + LICENSE + app/
//   opencode-chat-v<version>-linux.zip    → "Start-OpenCode-Chat.sh"  + LICENSE + app/
//
// The Linux archive marks the launcher executable so it can be double-clicked
// right after extraction. Documentation stays in the GitHub repository, so
// docs/ is intentionally left out of the downloads. Repository-only files such
// as .github workflows are also left out. node_modules, dist, release, caches,
// logs and local secrets are never included: the launcher installs
// dependencies and builds the app on the user's machine.
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import zlib from "node:zlib"
import { fileURLToPath } from "node:url"

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const projectRoot = path.resolve(appRoot, "..")
const docsRoot = path.join(projectRoot, "docs")
const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, "package.json"), "utf8"))
const version = String(pkg.version || "0.0.0")
const outDir = path.join(projectRoot, "release")

const SKIP_DIRS = new Set(["node_modules", "dist", "release", ".git", ".idea", ".vscode", "coverage", "tmp-tools"])
const SKIP_FILES = new Set([
  ".DS_Store",
  "Thumbs.db",
  "desktop.ini",
  ".npmrc",
  "tool-memory.json",
  "tool-state.json",
  // Local user data: provider definitions contain API keys and must never be
  // shipped in a source release.
  "custom-providers.json",
  // Holds the live API-bridge token; a fresh one is generated on first start.
  "api-bridge.json",
])
const SKIP_EXT = new Set([".log", ".tsbuildinfo", ".zip", ".tmp"])

function shouldSkip(relativePath, isDirectory) {
  const parts = relativePath.split("/")
  if (parts.some((part) => SKIP_DIRS.has(part))) return true
  if (isDirectory) return false
  const base = parts.at(-1)
  if (SKIP_FILES.has(base)) return true
  if (base.startsWith(".env")) return true
  if (base.startsWith("shot-") || base.startsWith("screenshot") || base.startsWith("mcp-image-")) return true
  if (SKIP_EXT.has(path.extname(base).toLowerCase())) return true
  return false
}

function collect(dir, prefix = "") {
  const files = []
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return files
  }
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = path.join(dir, entry.name)
    if (shouldSkip(relative, entry.isDirectory())) continue
    if (entry.isDirectory()) files.push(...collect(full, relative))
    else if (entry.isFile()) files.push({ full, relative })
  }
  return files
}

const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) crc = (crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)) >>> 0
  return (crc ^ 0xffffffff) >>> 0
}

function dosTime(date) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  return { time, day }
}

// Writes one archive. `mode` is stored in the Unix half of the external
// attributes so an extracted .sh keeps its executable bit; on Windows the same
// field is ignored and the 0644/0755 values are harmless.
function writeArchive(zipPath, files) {
  const now = new Date()
  const { time, day } = dosTime(now)
  const localParts = []
  const centralParts = []
  let offset = 0

  for (const file of files) {
    const data = fs.readFileSync(file.full)
    const deflated = zlib.deflateRawSync(data, { level: 9 })
    const useDeflate = deflated.length < data.length
    const payload = useDeflate ? deflated : data
    const method = useDeflate ? 8 : 0
    const name = Buffer.from(file.relative.replace(/\\/g, "/"), "utf8")
    const crc = crc32(data)
    const unixMode = (file.mode ?? 0o644) & 0o777

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(day, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(local, name, payload)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    // Version made by: Unix (3) in the high byte, zip 2.0 in the low byte, so
    // extractors honour the Unix mode stored in the external attributes.
    central.writeUInt16LE((3 << 8) | 20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(time, 12)
    central.writeUInt16LE(day, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(payload.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(((0o100000 | unixMode) << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, name)

    offset += local.length + name.length + payload.length
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)

  const zip = Buffer.concat([...localParts, ...centralParts, end])
  fs.writeFileSync(zipPath, zip)
  const digest = crypto.createHash("sha256").update(zip).digest("hex")
  fs.writeFileSync(`${zipPath}.sha256`, `${digest}  ${path.basename(zipPath)}\n`)
  console.log(`${path.basename(zipPath)}: ${(zip.length / 1024).toFixed(1)} KB (${files.length} files)`)
  console.log(`  sha256: ${digest}`)
  return digest
}

const license = path.join(docsRoot, "LICENSE")
const shared = [
  ...(fs.existsSync(license) ? [{ full: license, relative: "LICENSE" }] : []),
  ...collect(appRoot, "app"),
]

const targets = [
  {
    platform: "windows",
    launcher: path.join(projectRoot, "Start OpenCode Chat.cmd"),
    entry: { relative: "Start OpenCode Chat.cmd", mode: 0o644 },
  },
  {
    platform: "linux",
    launcher: path.join(projectRoot, "Start-OpenCode-Chat.sh"),
    entry: { relative: "Start-OpenCode-Chat.sh", mode: 0o755 },
  },
]

fs.mkdirSync(outDir, { recursive: true })

for (const target of targets) {
  const zipPath = path.join(outDir, `opencode-chat-v${version}-${target.platform}.zip`)
  const files = [
    ...(fs.existsSync(target.launcher)
      ? [{ full: target.launcher, relative: target.entry.relative, mode: target.entry.mode }]
      : []),
    ...shared,
  ].sort((a, b) => a.relative.localeCompare(b.relative))
  writeArchive(zipPath, files)
}
