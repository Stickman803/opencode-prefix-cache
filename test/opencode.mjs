import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"

const SELF = fileURLToPath(import.meta.url), HERE = dirname(SELF), WINDOWS = process.platform === "win32"
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
const SUMMARY = "## Objective\n- Made up.\n\n## Requirements\n- (none)\n\n## Next Move\n1. Go on."
const WINDOW = 131072, LINE = 96
const USAGE = `node test/opencode.mjs [--opencode PROGRAM] [--buffer 23%] [--background] [--plugin DIR [--options JSON]] [--keep]`

function screenServer() {
  const rows = Array.from({ length: 80 }, (_, i) => i + ' Button "made-up row ' + i + '"').join("\n")
  let views = 0
  createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params } = JSON.parse(line)
    if (id === undefined) return
    const answer = {
      initialize: () => ({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "screen", version: "0" } }),
      "tools/list": () => ({ tools: [{ name: "look", description: "Show the made-up screen.", inputSchema: { type: "object", properties: {} } }] }),
      "tools/call": () => ({ content: [{ type: "text", text: "view " + ++views }, { type: "text", text: rows }, { type: "image", mimeType: "image/png", data: PNG }] }),
    }[method]
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: answer ? answer() : {} }) + "\n")
  })
}

function pieces(raw) {
  const split = (text, keyed) => {
    const found = []
    let i = 1
    const skip = () => { while (/[\s,:]/.test(text[i])) i++ }
    const value = () => {
      const from = i
      let depth = 0, quoted = false
      for (; i < text.length; i++) {
        const c = text[i]
        if (quoted) {
          if (c === "\\") i++
          else if (c === '"') { quoted = false; if (!depth) { i++; break } }
        } else if (c === '"') quoted = true
        else if (c === "{" || c === "[") depth++
        else if (c === "}" || c === "]") { if (!depth) break; if (!--depth) { i++; break } }
        else if (c === "," && !depth) break
      }
      return text.slice(from, i)
    }
    for (skip(); i < text.length && !"]}".includes(text[i]); skip()) {
      if (!keyed) { found.push(value()); continue }
      const key = JSON.parse(value())
      skip()
      found.push([key, value()])
    }
    return found
  }
  const fields = Object.fromEntries(split(raw.trim(), true))
  return { fields, list: split(fields.messages, false) }
}

function standIn(steps) {
  const bodies = []
  let step = 0
  const server = createServer((req, res) => {
    let raw = ""
    req.setEncoding("utf8")
    req.on("data", (d) => (raw += d)).on("end", () => {
      if (req.method !== "POST") return res.end("{}")
      const summary = pieces(raw).list.at(-1).includes("summary that will be given to another agent")
      bodies.push({ raw, summary })
      const next = summary || bodies.some((b) => b.summary) ? undefined : steps[step++]
      const call = next && (next.tool === "read"
        ? { name: "read", arguments: JSON.stringify({ path: "roster.txt", offset: next.from, limit: next.lines }) }
        : { name: "screen_look", arguments: "{}" })
      const delta = summary ? { content: SUMMARY } : call ? { tool_calls: [{ index: 0, id: "call_" + step, type: "function", function: call }] } : { content: "Done." }
      const total = next?.size ?? 5000
      const say = (o) => res.write("data: " + JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "local", ...o }) + "\n\n")
      res.writeHead(200, { "content-type": "text/event-stream" })
      say({ choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] })
      say({ choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }] })
      say({ choices: [], usage: { prompt_tokens: total - 50, completion_tokens: 50, total_tokens: total } })
      res.end("data: [DONE]\n\n")
    })
  })
  return new Promise((done) => server.listen(0, "127.0.0.1", () => done({
    bodies, port: server.address().port, close: () => { server.closeAllConnections(); server.close() },
  })))
}

async function chat({ program, root, plugin, options, compaction, steps }) {
  const work = join(root, "work"), config = join(root, "config", "opencode")
  mkdirSync(work, { recursive: true })
  mkdirSync(config, { recursive: true })
  writeFileSync(join(work, "roster.txt"), Array.from({ length: 12000 }, (_, i) => ("made-up row " + i + " ledger harbor window filter column binder copper lantern meadow orchard parcel quarry ribbon").slice(0, LINE)).join("\n"))
  const { bodies, port, close } = await standIn(steps)
  const only = (action, resource) => [{ action, resource: "*", effect: "deny" }, { action, resource, effect: "allow" }]
  writeFileSync(join(config, "opencode.jsonc"), JSON.stringify({
    provider: { local: { npm: "@ai-sdk/openai-compatible", name: "stand-in", options: { baseURL: "http://127.0.0.1:" + port + "/v1", apiKey: "none" },
      models: { local: { name: "stand-in", limit: { context: WINDOW, output: 49152 }, attachment: true, tool_call: true, modalities: { input: ["text", "image"], output: ["text"] } } } } },
    model: "local/local", share: "disabled", websearch: false, snapshots: false, tool_output: { max_bytes: 60000 },
    compaction, plugins: [{ package: plugin.replaceAll("\\", "/"), options }], agents: { title: { disabled: true } },
    mcp: { servers: { screen: { type: "local", command: [process.execPath, SELF, "--screen"], codemode: false, timeout: { startup: 60000, catalog: 60000, execution: 60000 } } } },
    policies: [...only("provider.use", "local"), ...only("mcp.use", "screen")],
  }))
  const env = { ...process.env, PWD: work, INIT_CWD: work, OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_AUTOUPDATE: "1" }
  for (const name of ["config", "data", "state", "cache"]) env["XDG_" + name.toUpperCase() + "_HOME"] = join(root, name)
  const args = ["run", "--standalone", "--auto", "--format", "json", "--model", "local/local", "Check the made-up rows."]
  const p = WINDOWS
    ? spawn("cmd", ["/c", program, ...args], { cwd: work, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
    : spawn(program, args, { cwd: work, env, detached: true, stdio: ["ignore", "pipe", "pipe"] })
  let said = ""
  p.stdout.on("data", (d) => (said += d))
  p.stderr.on("data", (d) => (said += d))
  const stop = () => (WINDOWS ? spawn("taskkill", ["/F", "/T", "/PID", String(p.pid)], { windowsHide: true }) : process.kill(-p.pid, "SIGKILL"))
  const late = setTimeout(stop, 180000)
  await new Promise((done) => p.on("close", done).on("error", (e) => { said += e.message; done() }))
  clearTimeout(late)
  close()
  return { bodies, said }
}

const SIZES = [["read", 4000], ["look", 10000], ["look", 13000], ["read", 16000], ["read", 28000], ["read", 40000], ["read", 52000], ["read", 64000], ["read", 76000], ["read", 88000], ["read", 91000], ["look", 94400], ["last", 97700], ["read", 101600], ["read", 105500], ["read", 109900], ["read", 114300]]
const stepsEndingIn = (last) => SIZES.map(([tool, size], i) => ({
  tool: tool === "last" ? last : tool, size, from: 1 + 600 * i,
  lines: Math.round((((SIZES[i + 1]?.[1] ?? size + 4400) - size) * 4.4) / (LINE + 6)),
}))

const sameIds = (text) => text.replace(/\b(ses|msg|prt)_[0-9A-Za-z]+/g, "$1_ID").replace(/\barm(\d+-[a-z]+)-(on|of)\b/g, "arm$1")
const shared = (a, b) => { let i = 0; while (i < a.length && a[i] === b[i]) i++; return i }
const count = (text, words) => text.split(words).length - 1
const trims = (text) => ({ pictures: count(text, "earlier picture dropped"), texts: count(text, "rest of this earlier result was dropped") })

function compare(on, off) {
  const summary = on.bodies.find((b) => b.summary)
  if (!summary) return { problem: "no summary was asked for in " + on.bodies.length + " requests\n" + on.said.slice(-1500) }
  const sum = pieces(summary.raw)
  const steps = off.bodies.filter((b) => !b.summary).map((b) => pieces(b.raw))
  const step = steps.find((s) => s.list.length === sum.list.length - 1)
  const last = pieces(on.bodies[on.bodies.indexOf(summary) - 1].raw)
  const reuse = shared(sameIds(sum.fields.messages), sameIds(last.fields.messages)) / sameIds(sum.fields.messages).length
  if (!step) return { reuse, problem: "the summary request has " + sum.list.length + " messages, the normal steps have " + steps.map((s) => s.list.length).join(" ") }
  const at = step.list.findIndex((m, i) => sameIds(m) !== sameIds(sum.list[i]))
  if (at >= 0) return { reuse, problem: "the summary request leaves the normal step at message " + (at + 1) + " of " + step.list.length }
  if (sameIds(sum.fields.tools ?? "") !== sameIds(step.fields.tools ?? "")) return { reuse, problem: "the tools differ" }
  const other = Object.keys({ ...sum.fields, ...step.fields }).filter((k) => !["messages", "tools", "max_tokens", "max_completion_tokens"].includes(k) && sum.fields[k] !== step.fields[k])
  if (other.length) return { reuse, problem: "other fields differ: " + other }
  return { reuse, messages: step.list.length, trimmed: trims(sum.fields.messages) }
}

async function main() {
  const value = (name) => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1] }
  if (process.argv.includes("--help")) return console.log(USAGE)
  const program = value("--opencode") ?? "opencode"
  const compaction = { background: process.argv.includes("--background"), buffer: value("--buffer") ?? "23%" }
  const ours = resolve(HERE, "..")
  const arms = value("--plugin")
    ? [{ name: "your plugin", plugin: resolve(value("--plugin")), options: JSON.parse(value("--options") ?? "{}"), expect: () => true }]
    : [
        { name: "old pictures dropped", plugin: ours, options: {}, expect: (t) => t.pictures > 1 && !t.texts },
        { name: "old pictures dropped, old reads cut", plugin: ours, options: { tools: ["read"] }, expect: (t) => t.pictures > 1 && t.texts > 1 },
        { name: "the same with reach 5200", plugin: ours, options: { tools: ["read"], reach: 5200 }, expect: (t, last) => t.pictures === (last === "look" ? 2 : 1) && !t.texts },
        { name: "control: context hook only", plugin: join(HERE, "context-only"), options: {}, control: true },
      ]
  const top = mkdtempSync(join(tmpdir(), "prefix-cache-"))
  let bad = 0
  await Promise.all(arms.flatMap((arm, a) => ["read", "look"].map(async (last) => {
    const run = (auto) => chat({ program, root: join(top, ["arm" + a, last, auto ? "on" : "of"].join("-")), plugin: arm.plugin, options: arm.options, steps: stepsEndingIn(last), compaction: { ...compaction, auto } })
    const [on, off] = await Promise.all([run(true), run(false)])
    const { problem, reuse, messages, trimmed } = compare(on, off)
    const good = arm.control ? Boolean(problem && reuse !== undefined) : !problem && arm.expect(trimmed, last)
    if (!good) bad++
    const title = arm.name + ", compaction right after a " + (last === "look" ? "new picture" : "file read")
    console.log((good ? "ok   " : "FAIL ") + title + ": " +
      (problem ?? messages + " messages byte for byte the same as the normal step, " + trimmed.pictures + " pictures dropped, " + trimmed.texts + " reads cut") +
      (reuse === undefined ? "" : "; " + (reuse * 100).toFixed(1) + "% of the message bytes were in the request before it"))
  })))
  if (process.argv.includes("--keep")) console.log("kept " + top)
  else rmSync(top, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
  console.log((bad ? bad + " failed" : "all as expected") + ", compaction " + JSON.stringify(compaction))
  process.exitCode = bad ? 1 : 0
}

if (process.argv[2] === "--screen") screenServer()
else await main()
