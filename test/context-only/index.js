import { settings, trim } from "../../trim.js"

export default {
  id: "context-only",
  async setup(ctx) {
    const options = settings(ctx.options)
    await ctx.session.hook("context", (event) => { trim(event.messages, options) })
  },
}
