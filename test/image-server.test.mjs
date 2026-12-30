import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { createImageServer, defaultImageServer, rewriteMessageImages } from "../image-server.js"
import { createPlugin } from "../index.js"

const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
const PNG_BUF = Buffer.from(PNG_B64, "base64")
const PNG_URI = "data:image/png;base64," + PNG_B64
const PNG_SHA = createHash("sha256").update(PNG_BUF).digest("hex")

const JPEG_BUF = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9])
const WEBP_BUF = Buffer.from("RIFF\x1a\x00\x00\x00WEBPVP8 \x0e\x00\x00\x00\x30\x01\x00\x9d\x01\x2a\x01\x00\x01\x00\x00\x00\x00\x00", "latin1")
const GIF_BUF = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1")
const SVG_URI = "data:image/svg+xml;base64," + Buffer.from("<svg/>").toString("base64")

const text = (t) => ({ type: "text", text: t })
const ask = { role: "user", content: [text("Check the screen.")] }
const call = (tool = "computer") => ({ role: "assistant", content: [{ type: "tool-call", toolName: tool, input: {} }] })
const look = (n, uri = PNG_URI) => ({
  role: "tool",
  content: [{ type: "tool-result", toolName: "computer", result: { type: "content", value: [text("view " + n), { type: "file", mime: "image/png", uri }] } }],
})

async function loadPlugin(options, deps = {}) {
  const hooks = {}
  const plugin = createPlugin(deps)
  await plugin.setup({ options, session: { hook: async (name, fn) => { hooks[name] = fn } } })
  return async (kind, messages, providerID = "local") => {
    const event = { model: { providerID }, messages: structuredClone(messages) }
    await hooks[kind](event)
    return event.messages
  }
}

test("lazy startup ignores text-only and unsupported image MIME types", async (t) => {
  const srv = createImageServer()
  t.after(() => srv.close())

  assert.equal(srv.port, null)
  assert.equal(await srv.rewriteMessages([ask]), 0)
  assert.equal(srv.port, null)

  const svgMsgs = [{
    role: "user",
    content: [
      { type: "file", mime: "image/svg+xml", uri: SVG_URI },
      { type: "image", mimeType: "image/svg+xml", data: Buffer.from("<svg/>").toString("base64") },
    ],
  }]
  assert.equal(await srv.rewriteMessages(svgMsgs), 0)
  assert.equal(srv.port, null)
})

test("rewrites all supported image shapes, deduplicates by SHA-256, and is idempotent", async (t) => {
  const srv = createImageServer()
  t.after(() => srv.close())

  const msgs = [{
    role: "user",
    content: [
      { type: "file", mime: "image/png", uri: PNG_URI },
      { type: "media", mediaType: "image/jpeg", url: "data:image/jpeg;base64," + JPEG_BUF.toString("base64") },
      { type: "image_url", image_url: { url: "data:image/webp;base64," + WEBP_BUF.toString("base64") } },
      { type: "file", mime: "image/gif", uri: "data:image/gif;base64," + GIF_BUF.toString("base64") },
      { type: "image", mimeType: "image/png", data: PNG_B64 },
      { type: "image", mimeType: "image/png", data: PNG_URI },
      { type: "file", mime: "image/svg+xml", uri: SVG_URI },
      { type: "image", mimeType: "image/png", data: "https://example.com/keep.png" },
    ],
  }]

  assert.equal(await srv.rewriteMessages(msgs), 6)
  assert.equal(srv.size, 4)

  const [pUri, pUrl, pImgUrl, pGif, pRawImg, pDataImg, pSvg, pRemote] = msgs[0].content
  const expectedPng = `http://127.0.0.1:${srv.port}/${srv.secret}/${PNG_SHA}.png`
  assert.equal(pUri.uri, expectedPng)
  assert.equal(pRawImg.data, expectedPng)
  assert.equal(pDataImg.data, expectedPng)
  assert.ok(pUrl.url.endsWith(".jpg"))
  assert.ok(pImgUrl.image_url.url.endsWith(".webp"))
  assert.ok(pGif.uri.endsWith(".gif"))
  assert.equal(pSvg.uri, SVG_URI)
  assert.equal(pRemote.data, "https://example.com/keep.png")
  assert.equal(await srv.rewriteMessages(msgs), 0)

  const checks = [
    [pUri.uri, "image/png", PNG_BUF],
    [pUrl.url, "image/jpeg", JPEG_BUF],
    [pImgUrl.image_url.url, "image/webp", WEBP_BUF],
    [pGif.uri, "image/gif", GIF_BUF],
  ]
  for (const [url, mime, buf] of checks) {
    const res = await fetch(url)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("content-type"), mime)
    assert.equal(Number(res.headers.get("content-length")), buf.length)
    assert.equal(res.headers.get("cache-control"), "immutable, max-age=86400")
    assert.equal(res.headers.get("x-content-type-options"), "nosniff")
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), buf)
  }

  const headRes = await fetch(expectedPng, { method: "HEAD" })
  assert.equal(headRes.status, 200)
  assert.equal(headRes.headers.get("content-type"), "image/png")
  assert.equal((await headRes.arrayBuffer()).byteLength, 0)
})

test("rejects wrong secret, non-GET/HEAD methods, unknown hashes, queries, and traversal with 404", async (t) => {
  const srv = createImageServer()
  t.after(() => srv.close())

  const url = await srv.putBuffer(PNG_BUF, "image/png")
  assert.equal(await srv.putBuffer(Buffer.alloc(0), "image/png"), null)
  assert.equal(await srv.putBuffer(PNG_BUF, "image/svg+xml"), null)

  const badSecret = url.replace(srv.secret, "0".repeat(srv.secret.length))
  const shortSecret = url.replace(srv.secret, srv.secret.slice(0, 8))
  const missingHash = `http://127.0.0.1:${srv.port}/${srv.secret}/${"f".repeat(64)}.png`

  assert.equal((await fetch(badSecret)).status, 404)
  assert.equal((await fetch(shortSecret)).status, 404)
  assert.equal((await fetch(missingHash)).status, 404)
  assert.equal((await fetch(url + "?v=1")).status, 404)
  assert.equal((await fetch(`http://127.0.0.1:${srv.port}/`)).status, 404)
  assert.equal((await fetch(`http://127.0.0.1:${srv.port}/${srv.secret}/../${PNG_SHA}.png`)).status, 404)
  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
    assert.equal((await fetch(url, { method })).status, 404)
  }
  assert.throws(() => createImageServer({ secret: "not-hex!" }), /lowercase hex/)
  assert.throws(() => createImageServer({ secret: "" }), /lowercase hex/)
})

test("LRU eviction keeps recently accessed entries and drops the least recently used", async (t) => {
  const srv = createImageServer({ maxEntries: 2 })
  t.after(() => srv.close())

  const uA = await srv.putBuffer(Buffer.from("imgA"), "image/png")
  const uB = await srv.putBuffer(Buffer.from("imgB"), "image/png")
  assert.equal(srv.size, 2)
  assert.equal((await fetch(uA)).status, 200)

  const uC = await srv.putBuffer(Buffer.from("imgC"), "image/png")
  assert.equal(srv.size, 2)
  assert.equal((await fetch(uA)).status, 200)
  assert.equal((await fetch(uB)).status, 404)
  assert.equal((await fetch(uC)).status, 200)

  await srv.close()
  assert.equal(srv.port, null)
  assert.equal(srv.size, 0)
})

test("rewriteMessageImages helper works with defaultImageServer and cleans up", async (t) => {
  t.after(() => defaultImageServer.close())
  const msgs = [look(1)]
  assert.equal(await rewriteMessageImages(msgs), 1)
  const url = msgs[0].content[0].result.value[1].uri
  assert.ok(url.startsWith(`http://127.0.0.1:${defaultImageServer.port}/${defaultImageServer.secret}/${PNG_SHA}.png`))
  assert.equal((await fetch(url)).status, 200)
})

test("plugin loopbackImages is opt-in, trims before rewriting, and matches context with compaction", async (t) => {
  const offSrv = createImageServer()
  const onSrv = createImageServer()
  t.after(async () => {
    await offSrv.close()
    await onSrv.close()
  })

  const chat = [ask, call(), look(1, "data:image/png;base64," + JPEG_BUF.toString("base64")), call(), look(2, PNG_URI)]

  const runOff = await loadPlugin({}, { imageServer: offSrv })
  const offOut = await runOff("context", chat, "local")
  assert.equal(offSrv.port, null)
  assert.equal(offOut[2].content[0].result.value[1].text, "[earlier picture dropped; look again if needed]")
  assert.equal(offOut[4].content[0].result.value[1].uri, PNG_URI)

  const runOn = await loadPlugin({ loopbackImages: true }, { imageServer: onSrv })
  const step = await runOn("context", chat, "local")
  const summary = await runOn("compaction", chat, "local")
  assert.deepEqual(summary, step)
  assert.equal(onSrv.size, 1)
  assert.equal(step[2].content[0].result.value[1].text, "[earlier picture dropped; look again if needed]")
  assert.equal(
    step[4].content[0].result.value[1].uri,
    `http://127.0.0.1:${onSrv.port}/${onSrv.secret}/${PNG_SHA}.png`,
  )
})

test("OPENCODE_PREFIX_CACHE_LOOPBACK_IMAGES enables opt-in unless config explicitly sets false", async (t) => {
  const envSrv = createImageServer()
  const overrideSrv = createImageServer()
  t.after(async () => {
    await envSrv.close()
    await overrideSrv.close()
  })

  const chat = [ask, call(), look(1)]
  const runEnv = await loadPlugin({}, { imageServer: envSrv, env: { OPENCODE_PREFIX_CACHE_LOOPBACK_IMAGES: "1" } })
  const envOut = await runEnv("context", chat, "local")
  assert.ok(envOut[2].content[0].result.value[1].uri.startsWith(`http://127.0.0.1:${envSrv.port}/`))

  const runOverride = await loadPlugin(
    { loopbackImages: false },
    { imageServer: overrideSrv, env: { OPENCODE_PREFIX_CACHE_LOOPBACK_IMAGES: "true" } },
  )
  const overrideOut = await runOverride("context", chat, "local")
  assert.equal(overrideSrv.port, null)
  assert.equal(overrideOut[2].content[0].result.value[1].uri, PNG_URI)
})

test("loopbackProviders restricts URL rewriting while leaving cloud providers inline", async (t) => {
  const srv = createImageServer()
  t.after(() => srv.close())

  const chat = [ask, call(), look(1), call(), look(2)]
  const run = await loadPlugin(
    { loopbackImages: true, providers: ["local", "cloud"], loopbackProviders: ["local"] },
    { imageServer: srv },
  )

  const cloudOut = await run("context", chat, "cloud")
  assert.equal(srv.port, null)
  assert.equal(cloudOut[2].content[0].result.value[1].text, "[earlier picture dropped; look again if needed]")
  assert.equal(cloudOut[4].content[0].result.value[1].uri, PNG_URI)

  const otherOut = await run("context", chat, "unlisted")
  assert.deepEqual(otherOut, chat)

  const localOut = await run("context", chat, "local")
  assert.equal(localOut[2].content[0].result.value[1].text, "[earlier picture dropped; look again if needed]")
  assert.ok(localOut[4].content[0].result.value[1].uri.startsWith(`http://127.0.0.1:${srv.port}/`))
})
