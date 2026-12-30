import assert from "node:assert/strict"
import { test } from "node:test"
import plugin from "../index.js"
import { mayGo, settings, tokens, trim } from "../trim.js"

const PNG = "data:image/png;base64,iVBORw0KGgo="
const text = (t) => ({ type: "text", text: t })
const words = (n) => "y".repeat(Math.round(n * 2.6))
const ask = { role: "user", content: [text("Check the made-up rows.")] }
const call = (tool, thought = 0) => ({ role: "assistant", content: [{ type: "reasoning", text: "Next." + words(thought) }, { type: "tool-call", toolName: tool, input: {} }] })
const result = (tool, value) => ({ role: "tool", content: [{ type: "tool-result", toolName: tool, result: { type: "content", value } }] })
const look = (n, rows = 300) => result("computer", [text("view " + n), text(words(rows)), { type: "file", mime: "image/png", uri: PNG }])
const page = (n, size) => result("browser", [text("page " + n + " " + "z".repeat(size))])
const read = (n) => ({ role: "tool", content: [{ type: "tool-result", toolName: "read", result: { type: "text", value: words(n) } }] })
const hasPicture = (m) => JSON.stringify(m).includes(PNG)
const isCut = (m) => JSON.stringify(m).includes("rest of this earlier result was dropped")
const trimmed = (messages, options) => { const copy = structuredClone(messages); trim(copy, settings(options)); return copy }

async function load(options) {
  const hooks = {}
  await plugin.setup({ options, session: { hook: async (name, fn) => { hooks[name] = fn } } })
  return (kind, messages, providerID = "local") => {
    const event = { model: { providerID }, messages: structuredClone(messages) }
    hooks[kind](event)
    return event.messages
  }
}

test("only the newest picture stays, the text beside an old one stays too", () => {
  const out = trimmed([ask, call("computer"), look(1), call("computer"), look(2), call("computer"), look(3)])
  assert.deepEqual([2, 4, 6].map((i) => hasPicture(out[i])), [false, false, true])
  assert.equal(out[2].content[0].result.value[0].text, "view 1")
})

test("keepPictures", () => {
  const chat = [ask, ...[1, 2, 3, 4].flatMap((n) => [call("computer"), look(n)])]
  const kept = (messages) => [0, 1, 2, 9].map((keepPictures) => trimmed(messages, { keepPictures }).filter(hasPicture).length)
  assert.deepEqual(kept(chat), [1, 1, 2, 4])
  assert.deepEqual(kept([...chat, call("read")]), [0, 1, 2, 4])
})

test("every shape a picture comes in", () => {
  const shapes = [
    { type: "file", mime: "image/png", uri: PNG },
    { type: "media", mediaType: "image/jpeg", data: "AAAA" },
    { type: "image", data: "AAAA", mimeType: "image/png" },
    { type: "image_url", image_url: { url: PNG } },
  ]
  for (const shape of shapes) {
    const out = trimmed([ask, call("t"), result("t", [shape]), call("t"), result("t", [shape])])
    assert.deepEqual(out[2].content[0].result.value, [text("[earlier picture dropped; look again if needed]")])
    assert.deepEqual(out[4].content[0].result.value, [shape])
  }
})

test("long results of the named tools are cut in batches, others never", () => {
  const cut = (n) => trimmed([ask, ...Array.from({ length: n }, (_, i) => [call("browser"), page(i, 20000)]).flat()], { tools: ["browser"] }).filter(isCut).length
  assert.deepEqual([2, 4, 5, 7, 8].map(cut), [0, 0, 3, 3, 6])
  const others = [ask, ...Array.from({ length: 8 }, () => [call("read"), read(9000)]).flat()]
  assert.deepEqual(trimmed(others, { tools: ["browser"] }), others)
  const short = [ask, ...Array.from({ length: 8 }, (_, i) => [call("browser"), page(i, 100)]).flat()]
  assert.deepEqual(trimmed(short, { tools: ["browser"] }), short)
})

const mixed = [ask, ...Array.from({ length: 9 }, (_, i) => [call("computer"), look(i), call("computer"), look(i + 10), call("browser"), page(i, 9000)]).flat()]
const both = [{ tools: ["browser"] }, { tools: ["browser"], reach: 5200 }]

test("trimming twice changes nothing more", () => {
  for (const options of both) {
    const once = trimmed(mixed, options)
    assert.ok(once.filter(hasPicture).length < mixed.filter(hasPicture).length)
    assert.deepEqual(trimmed(once, options), once)
  }
})

test("reach counts from the start of the item to the end of the last reply before it went stale", () => {
  const edge = (gap) => [ask, call("computer"), look(1), call("computer", gap), look(2)]
  const options = settings({ reach: 5200 })
  const spare = 5200 - tokens(edge(0)[2]) - tokens(edge(0)[3])
  assert.ok(spare > 1000)
  assert.deepEqual([spare - 2, spare + 2].map((gap) => mayGo(edge(gap), options)(2, 4)), [true, false])
  assert.deepEqual([spare - 2, spare + 2].map((gap) => hasPicture(trimmed(edge(gap), { reach: 5200 })[2])), [false, true])
})

test("what the model has not answered yet is never touched, however much of it came at once", () => {
  const looks = [ask, call("computer"), look(1), look(2)]
  assert.deepEqual(trimmed(looks), looks)
  assert.deepEqual(trimmed([...looks, call("computer")]).map(hasPicture), [false, false, false, true, false])
  const reads = [ask, call("read"), ...Array.from({ length: 5 }, () => read(9000))]
  assert.deepEqual(trimmed(reads, { tools: ["read"] }), reads)
  assert.equal(trimmed([...reads, call("read")], { tools: ["read"] }).filter(isCut).length, 3)
})

test("results that came together count from the reply after them", () => {
  const chat = [ask, call("computer"), look(1), look(2), call("computer")]
  const enough = tokens(chat[2]) + tokens(chat[3]) + tokens(chat[4])
  assert.deepEqual([enough, enough - 1].map((reach) => hasPicture(trimmed(chat, { reach })[2])), [false, true])
})

test("a cut never splits a character", () => {
  for (const at of [1498, 1499, 1500]) {
    const long = result("read", [text("a".repeat(at) + "\u{1F600}" + "b".repeat(9000))])
    const chat = [ask, ...Array.from({ length: 5 }, () => [call("read"), long]).flat()]
    const once = trimmed(chat, { tools: ["read"] })
    assert.ok(isCut(once[2]) && once[2].content[0].result.value[0].text.isWellFormed())
    assert.deepEqual(trimmed(once, { tools: ["read"] }), once)
  }
})

test("a picture that was kept because it was too far back stays kept", () => {
  const chat = [ask, call("computer"), look(1), call("read"), read(9000), call("computer"), look(2)]
  assert.deepEqual(trimmed(chat, { reach: 5200 }), chat)
  for (const n of [3, 4, 5, 6]) {
    chat.push(call("computer"), look(n))
    assert.deepEqual(trimmed(chat, { reach: 5200 })[2], chat[2])
  }
})

test("the summary request gets the same messages as the next normal step", async () => {
  for (const options of both) {
    const run = await load(options)
    const step = run("context", mixed)
    assert.ok(step.filter(hasPicture).length < mixed.filter(hasPicture).length)
    assert.equal(JSON.stringify(run("compaction", mixed)), JSON.stringify(step))
  }
})

test("providers limits the plugin to the ones named", async () => {
  const run = await load({ providers: ["local"] })
  const chat = [ask, call("computer"), look(1), call("computer"), look(2)]
  assert.deepEqual(run("context", chat, "elsewhere"), chat)
  assert.notDeepEqual(run("context", chat, "local"), chat)
})

test("a misspelt or wrong option stops the plugin from loading", () => {
  assert.throws(() => settings({ keepPicture: 1 }), /no option keepPicture/)
  assert.throws(() => settings({ tools: "browser" }), /tools is a list/)
  assert.throws(() => settings({ reach: "5200" }), /reach is a number/)
  assert.throws(() => settings({ batch: 0 }), /batch is a whole number, 1 or more/)
  assert.throws(() => settings({ batch: 0.5 }), /batch is a whole number/)
  assert.throws(() => settings({ keepPictures: 1.5 }), /keepPictures is a whole number/)
  assert.throws(() => settings({ charsPerToken: 0 }), /charsPerToken is a number/)
  assert.throws(() => settings({ loopbackImages: "yes" }), /loopbackImages is true or false/)
  assert.throws(() => settings({ loopbackProviders: "local" }), /loopbackProviders is a list/)
  assert.throws(() => settings({ loopbackMaxEntries: 0 }), /loopbackMaxEntries is a whole number, 1 or more/)
  assert.throws(() => settings({ loopbackMaxEntries: 1.5 }), /loopbackMaxEntries is a whole number/)
  assert.equal(settings({ reach: null }).reach, null)
  assert.equal(settings(undefined).keepPictures, 1)
  assert.equal(settings(undefined).loopbackImages, false)
  assert.deepEqual(settings(undefined).loopbackProviders, [])
  assert.equal(settings(undefined).loopbackMaxEntries, 256)
})

test("random chats: with reach no request ever steps back further than it, without it some do", () => {
  let seed = 7
  const roll = (n) => (seed = (seed * 48271) % 2147483647) % n
  const size = (messages) => messages.reduce((n, m) => n + tokens(m), 0)
  const steppedBack = (was, now) => {
    const at = was.findIndex((m, i) => JSON.stringify(m) !== JSON.stringify(now[i]))
    return at < 0 ? 0 : size(was.slice(at))
  }
  const far = { guarded: 0, free: 0 }
  let requests = 0, trims = 0
  for (let chat = 0; chat < 150; chat++) {
    const raw = [ask]
    const seen = { guarded: [], free: [] }
    for (let n = 0; n < 30; n++) {
      const kind = roll(10)
      if (kind < 6) raw.push(call("computer", roll(400)), look(n, roll(900)))
      else if (kind < 7) raw.push(call("computer"), look(n), look(n + 100))
      else if (kind < 8) raw.push(call("browser"), page(n, 3000 + roll(20000)))
      else if (kind < 9) raw.push(call("read"), read(roll(9000)))
      else raw.push({ role: "assistant", content: [text("Done so far.")] }, ask, call("read"), read(200))
      for (const [name, reach] of [["guarded", 5200], ["free", null]]) {
        const now = trimmed(raw, { tools: ["browser"], reach })
        const reply = raw[seen[name].length]
        const cached = reply?.role === "assistant" ? [...seen[name], reply] : seen[name]
        if (steppedBack(cached, now) > 5200) far[name]++
        if (name === "guarded") trims += now.filter((m, i) => JSON.stringify(m) !== JSON.stringify(raw[i])).length
        seen[name] = now
      }
      requests++
    }
  }
  assert.equal(requests, 4500)
  assert.equal(far.guarded, 0)
  assert.ok(far.free > 100, "without the guard: " + far.free)
  assert.ok(trims > 1000)
})
