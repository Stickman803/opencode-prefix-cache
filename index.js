import { settings, trim } from "./trim.js"

export default {
  id: "prefix-cache",
  async setup(ctx) {
    const options = settings(ctx.options)
    const run = (event) => {
      if (options.providers.length && !options.providers.includes(event.model?.providerID)) return
      trim(event.messages, options)
    }
    await ctx.session.hook("context", run)
    await ctx.session.hook("compaction", run)
  },
}
