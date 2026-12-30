const PICTURE_NOTE = "[earlier picture dropped; look again if needed]"
const TEXT_NOTE = "\n[... the rest of this earlier result was dropped; run the tool again if needed]"

const DEFAULTS = {
  providers: [],
  keepPictures: 1,
  tools: [],
  keepTexts: 2,
  batch: 3,
  longerThan: 6000,
  head: 1500,
  reach: null,
  charsPerToken: 2.6,
  pictureTokens: 3072,
  messageTokens: 12,
  loopbackImages: false,
  loopbackProviders: [],
  loopbackMaxEntries: 256,
}

export function settings(given = {}) {
  for (const [name, value] of Object.entries(given ?? {})) {
    if (!(name in DEFAULTS)) throw new Error("prefix-cache has no option " + name)
    if (typeof DEFAULTS[name] === "boolean") {
      if (typeof value !== "boolean") throw new Error("prefix-cache: " + name + " is true or false")
    } else if (Array.isArray(DEFAULTS[name])) {
      if (!Array.isArray(value)) throw new Error("prefix-cache: " + name + " is a list")
    } else if (!(name === "reach" && value === null)) {
      const least = LEAST[name] ?? 0, whole = WHOLE.includes(name)
      if (!(typeof value === "number" && value >= least && value < Infinity) || (whole && !Number.isInteger(value)))
        throw new Error("prefix-cache: " + name + " is a " + (whole ? "whole " : "") + "number, " + least + " or more")
    }
  }
  return { ...DEFAULTS, ...given }
}

const LEAST = { batch: 1, charsPerToken: 0.1, loopbackMaxEntries: 1 }
const WHOLE = ["keepPictures", "keepTexts", "batch", "longerThan", "head", "loopbackMaxEntries"]

const isObject = (v) => v !== null && typeof v === "object"

const isPicture = (p) =>
  isObject(p) &&
  ["file", "media", "image", "image_url"].includes(p.type) &&
  (String(p.mime ?? p.mediaType ?? "").startsWith("image/") ||
    String(p.uri ?? p.url ?? p.image_url?.url ?? "").startsWith("data:image/") ||
    (p.type === "image" && typeof p.data === "string"))

const pictures = (v) =>
  isPicture(v) ? 1 : isObject(v) ? Object.values(v).reduce((n, x) => n + pictures(x), 0) : 0

const characters = (v) =>
  typeof v === "string"
    ? v.startsWith("data:") ? 0 : v.length
    : isObject(v) && !isPicture(v) ? Object.values(v).reduce((n, x) => n + characters(x), 0) : 0

const isText = (key, value) => (key === "text" || key === "value") && typeof value === "string"

const longest = (v) =>
  isObject(v) ? Math.max(0, ...Object.entries(v).map(([k, x]) => (isText(k, x) ? x.length : longest(x)))) : 0

const change = (v, edit) =>
  Array.isArray(v)
    ? v.map((x) => edit(undefined, x) ?? change(x, edit))
    : isObject(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, edit(k, x) ?? change(x, edit)])) : v

const withoutPictures = (v) => change(v, (_, x) => (isPicture(x) ? { type: "text", text: PICTURE_NOTE } : undefined))

const start = (x, head) => x.slice(0, /[\uD800-\uDBFF]/.test(x[head - 1] ?? "") ? head - 1 : head)

const shortened = (v, head) =>
  change(v, (k, x) => (isText(k, x) && x.length > head + TEXT_NOTE.length ? start(x, head) + TEXT_NOTE : undefined))

export const tokens = (message, options = DEFAULTS) =>
  Math.ceil(characters(message?.content) / options.charsPerToken) +
  pictures(message?.content) * options.pictureTokens +
  options.messageTokens

export function mayGo(messages, options = DEFAULTS) {
  const before = [0], replies = []
  messages.forEach((message, i) => {
    if (message?.role === "assistant") replies.push(i)
    before.push(before[i] + tokens(message, options))
  })
  return (item, stale) => {
    const answered = replies.find((i) => i > item)
    if (answered === undefined) return false
    const cached = Math.max(answered, replies.findLast((i) => i < stale) ?? -1)
    return options.reach === null || before[cached + 1] - before[item] <= options.reach
  }
}

export function trim(messages, options = DEFAULTS) {
  const free = mayGo(messages, options)
  const shown = [], long = []
  messages.forEach((message, at) => {
    if (message?.role !== "tool" || !Array.isArray(message.content)) return
    if (pictures(message.content)) shown.push(at)
    message.content.forEach((part, i) => {
      if (options.tools.includes(part?.toolName ?? part?.name) && longest(part) > options.longerThan) long.push({ at, i })
    })
  })

  const texts = long.filter(({ at }, n) => {
    const due = options.keepTexts + (Math.floor(n / options.batch) + 1) * options.batch - 1
    return due < long.length && free(at, long[due].at)
  })
  const looks = shown.filter((at, n) => n + options.keepPictures < shown.length && free(at, shown[n + options.keepPictures]))

  for (const { at, i } of texts)
    messages[at].content = messages[at].content.map((part, j) => (j === i ? shortened(part, options.head) : part))
  for (const at of looks) messages[at].content = withoutPictures(messages[at].content)
  return { pictures: looks.length, texts: texts.length }
}
