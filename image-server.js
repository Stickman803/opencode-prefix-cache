import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"

const DEFAULT_MAX_ENTRIES = 256
const DATA_URI_RE = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i
const SUPPORTED_DATA_URI_RE = /^data:image\/(?:png|jpe?g|webp|gif);base64,/i
const HASH_PATH_RE = /^\/([0-9a-f]+)\/([0-9a-f]{64}\.([a-z0-9]+))$/

const MIME_EXT = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
}

const EXT_MIME = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
}

function normalizeMime(raw) {
  const mime = String(raw ?? "").trim().toLowerCase()
  const ext = MIME_EXT[mime]
  if (!ext) return null
  return { mime: EXT_MIME[ext], ext }
}

function parseDataUri(uri) {
  if (typeof uri !== "string") return null
  const m = DATA_URI_RE.exec(uri.trim())
  if (!m) return null
  const info = normalizeMime(m[1])
  if (!info) return null
  const buf = Buffer.from(m[2], "base64")
  if (!buf.length) return null
  return { buf, mime: info.mime, ext: info.ext }
}

function parseRawImagePart(part) {
  if (part?.type !== "image" || typeof part.data !== "string") return null
  const trimmed = part.data.trim()
  if (!trimmed || /^https?:\/\//i.test(trimmed)) return null
  if (/^data:image\//i.test(trimmed)) return parseDataUri(trimmed)
  const info = normalizeMime(part.mimeType ?? part.mime ?? part.mediaType ?? "image/png")
  if (!info) return null
  const buf = Buffer.from(trimmed, "base64")
  if (!buf.length) return null
  return { buf, mime: info.mime, ext: info.ext }
}

function hasRewritableImage(v) {
  if (Array.isArray(v)) return v.some(hasRewritableImage)
  if (!v || typeof v !== "object") return false
  if (typeof v.uri === "string" && SUPPORTED_DATA_URI_RE.test(v.uri.trim())) return true
  if (typeof v.url === "string" && SUPPORTED_DATA_URI_RE.test(v.url.trim())) return true
  if (typeof v.image_url?.url === "string" && SUPPORTED_DATA_URI_RE.test(v.image_url.url.trim())) return true
  if (v.type === "image" && typeof v.data === "string") {
    const trimmed = v.data.trim()
    if (trimmed && !/^https?:\/\//i.test(trimmed)) {
      if (/^data:image\//i.test(trimmed)) {
        if (SUPPORTED_DATA_URI_RE.test(trimmed)) return true
      } else if (normalizeMime(v.mimeType ?? v.mime ?? v.mediaType ?? "image/png")) {
        return true
      }
    }
  }
  return Object.values(v).some((x) => x && typeof x === "object" && hasRewritableImage(x))
}

export function createImageServer(options = {}) {
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES)
  const secret = options.secret ?? randomBytes(16).toString("hex")
  if (typeof secret !== "string" || !/^[0-9a-f]+$/.test(secret)) {
    throw new Error("image-server: secret must be a non-empty lowercase hex string")
  }
  const secretBuf = Buffer.from(secret, "utf8")
  const entries = new Map()
  let serverPromise = null
  let activeServer = null
  let activePort = null

  const touch = (key, entry) => {
    if (entries.has(key)) entries.delete(key)
    entries.set(key, entry)
    while (entries.size > maxEntries) {
      entries.delete(entries.keys().next().value)
    }
  }

  const handleRequest = (req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(404)
      res.end()
      return
    }
    const rawUrl = typeof req.url === "string" ? req.url : ""
    const m = HASH_PATH_RE.exec(rawUrl)
    if (!m) {
      res.writeHead(404)
      res.end()
      return
    }
    const reqSecretBuf = Buffer.from(m[1], "utf8")
    if (reqSecretBuf.length !== secretBuf.length || !timingSafeEqual(reqSecretBuf, secretBuf)) {
      res.writeHead(404)
      res.end()
      return
    }
    const key = m[2]
    const entry = entries.get(key)
    if (!entry || !EXT_MIME[m[3]]) {
      res.writeHead(404)
      res.end()
      return
    }
    touch(key, entry)
    res.writeHead(200, {
      "Content-Type": entry.mime,
      "Content-Length": entry.buf.length,
      "Cache-Control": "immutable, max-age=86400",
      "X-Content-Type-Options": "nosniff",
    })
    res.end(req.method === "HEAD" ? undefined : entry.buf)
  }

  const ensureStarted = () => {
    if (!serverPromise) {
      serverPromise = new Promise((resolve, reject) => {
        const srv = createServer(handleRequest)
        srv.unref()
        const onError = (err) => {
          serverPromise = null
          reject(err)
        }
        srv.once("error", onError)
        srv.listen(0, "127.0.0.1", () => {
          srv.removeListener("error", onError)
          activeServer = srv
          activePort = srv.address().port
          resolve({ port: activePort, baseUrl: `http://127.0.0.1:${activePort}/${secret}` })
        })
      })
    }
    return serverPromise
  }

  const store = (buf, mime, ext, baseUrl) => {
    const hash = createHash("sha256").update(buf).digest("hex")
    const key = `${hash}.${ext}`
    touch(key, { buf, mime })
    return `${baseUrl}/${key}`
  }

  const rewriteNode = (node, baseUrl, counter) => {
    if (Array.isArray(node)) {
      let changed = false
      const out = node.map((item) => {
        const next = rewriteNode(item, baseUrl, counter)
        if (next !== item) changed = true
        return next
      })
      return changed ? out : node
    }
    if (!node || typeof node !== "object") return node

    if (typeof node.uri === "string" && /^data:image\//i.test(node.uri.trim())) {
      const parsed = parseDataUri(node.uri)
      if (parsed) {
        counter.count++
        return { ...node, uri: store(parsed.buf, parsed.mime, parsed.ext, baseUrl) }
      }
    }
    if (typeof node.url === "string" && /^data:image\//i.test(node.url.trim())) {
      const parsed = parseDataUri(node.url)
      if (parsed) {
        counter.count++
        return { ...node, url: store(parsed.buf, parsed.mime, parsed.ext, baseUrl) }
      }
    }
    if (typeof node.image_url?.url === "string" && /^data:image\//i.test(node.image_url.url.trim())) {
      const parsed = parseDataUri(node.image_url.url)
      if (parsed) {
        counter.count++
        return { ...node, image_url: { ...node.image_url, url: store(parsed.buf, parsed.mime, parsed.ext, baseUrl) } }
      }
    }
    if (node.type === "image" && typeof node.data === "string" && !/^https?:\/\//i.test(node.data.trim())) {
      const parsed = parseRawImagePart(node)
      if (parsed) {
        counter.count++
        return { ...node, mimeType: parsed.mime, data: store(parsed.buf, parsed.mime, parsed.ext, baseUrl) }
      }
    }

    let changed = false
    const out = {}
    for (const [k, v] of Object.entries(node)) {
      if (v && typeof v === "object") {
        const next = rewriteNode(v, baseUrl, counter)
        out[k] = next
        if (next !== v) changed = true
      } else {
        out[k] = v
      }
    }
    return changed ? out : node
  }

  return {
    secret,
    get port() { return activePort },
    get size() { return entries.size },
    ensureStarted,
    async putBuffer(buf, mime = "image/png") {
      const info = normalizeMime(mime)
      if (!info || !Buffer.isBuffer(buf) || !buf.length) return null
      const { baseUrl } = await ensureStarted()
      return store(buf, info.mime, info.ext, baseUrl)
    },
    async rewriteMessages(messages) {
      if (!Array.isArray(messages) || !messages.some(hasRewritableImage)) return 0
      const { baseUrl } = await ensureStarted()
      const counter = { count: 0 }
      for (let i = 0; i < messages.length; i++) {
        const m = messages[i]
        if (m && typeof m === "object" && m.content !== undefined) {
          const next = rewriteNode(m.content, baseUrl, counter)
          if (next !== m.content) m.content = next
        }
      }
      return counter.count
    },
    close() {
      if (!activeServer) return Promise.resolve()
      const srv = activeServer
      activeServer = null
      activePort = null
      serverPromise = null
      entries.clear()
      return new Promise((resolve) => {
        srv.closeAllConnections?.()
        srv.close(() => resolve())
      })
    },
  }
}

export const defaultImageServer = createImageServer()

export async function rewriteMessageImages(messages, server = defaultImageServer) {
  return server.rewriteMessages(messages)
}
