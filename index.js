import { createImageServer } from "./image-server.js"
import { settings, trim } from "./trim.js"

function envLoopbackEnabled(env = process.env) {
  const raw = String(env.OPENCODE_PREFIX_CACHE_LOOPBACK_IMAGES ?? "").trim().toLowerCase()
  return raw === "1" || raw === "true"
}

export function createPlugin(deps = {}) {
  return {
    id: "prefix-cache",
    async setup(ctx) {
      const rawOptions = ctx.options ?? {}
      const given = rawOptions.loopbackImages === undefined && envLoopbackEnabled(deps.env)
        ? { ...rawOptions, loopbackImages: true }
        : rawOptions
      const options = settings(given)
      const imageServer = options.loopbackImages
        ? (deps.imageServer ?? createImageServer({ maxEntries: options.loopbackMaxEntries }))
        : null
      const allowed = (providerID) => !options.providers.length || options.providers.includes(providerID)
      const rewriteAllowed = (providerID) =>
        Boolean(imageServer) && (!options.loopbackProviders.length || options.loopbackProviders.includes(providerID))
      const run = imageServer
        ? async (event) => {
            const providerID = event.model?.providerID
            if (!allowed(providerID)) return
            trim(event.messages, options)
            if (rewriteAllowed(providerID)) await imageServer.rewriteMessages(event.messages)
          }
        : (event) => {
            if (!allowed(event.model?.providerID)) return
            trim(event.messages, options)
          }
      await ctx.session.hook("context", run)
      await ctx.session.hook("compaction", run)
    },
  }
}

export { createImageServer }
export default createPlugin()
