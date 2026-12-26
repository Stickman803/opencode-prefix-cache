# opencode-prefix-cache

An [OpenCode](https://github.com/anomalyco/opencode) plugin that drops old screenshots and old tool output from what the model is sent, without making a local model server read the whole chat again.

A local server (llama.cpp and the like) keeps the last request in memory and only reads what comes after the first difference. Trimming history changes the past, so a careless trim costs a full re-read: minutes, on a long chat. This plugin trims so that the difference stays near the end:

- **The summary gets the same trim as every other request.** OpenCode builds its compaction request separately. A plugin that trims only normal steps sends a different history there, and the server starts over just when the chat is at its longest.
- **Pictures go as soon as a newer one has been answered**, so the change sits a step or two back.
- **Long texts go in batches**, so most requests change nothing old at all.
- **`reach` caps how far back a change may land**, for models that can only step back a little (sliding-window attention, recurrent layers). What is already too far back stays whole for good.
- **Nothing the model has not answered yet is touched.** Five files read in one step all arrive whole.

## Use

In `opencode.jsonc`:

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode-prefix-cache",
      "options": { "tools": ["read"], "providers": ["my-local-server"] }
    }
  ]
}
```

| Option | Default | |
|---|---|---|
| `providers` | `[]` | provider IDs to trim for; empty means all |
| `keepPictures` | `1` | newest tool results with pictures to keep |
| `tools` | `[]` | tools whose long results may be cut; empty means none |
| `keepTexts` | `2` | newest long results to keep whole |
| `batch` | `3` | long results cut at a time |
| `longerThan` | `6000` | characters that make a result long |
| `head` | `1500` | characters kept from the start of a cut result |
| `reach` | `null` | most tokens a change may step back; `null` is no limit |
| `charsPerToken`, `pictureTokens`, `messageTokens` | `2.6`, `3072`, `12` | how `reach` estimates tokens; set them for your model |

A cut result ends with a note saying so, and a dropped picture leaves one, so the model can look again.

## What was measured

`npm run test:opencode` runs the real OpenCode against a stand-in server and compares the raw request bodies. With OpenCode 2.4.1 and 2.6.7 on Windows, at the moment it asks for its summary:

| | Summary request already in the server's cache |
|---|---|
| this plugin, old pictures dropped | 95% |
| this plugin, old reads cut as well | 84 to 85% |
| the same trim on normal steps only | 9 to 10% |

That is the share of message bytes identical to the request before, which is what a prefix cache can reuse. It is not a timing on a real model. The summary request was byte for byte the next normal step plus the summary prompt in every run with the plugin.

`npm test` runs the unit tests, among them 4,500 requests from random chats in which no change ever lands further back than `reach`.

## Limits

- It uses OpenCode's `context` and `compaction` session hooks, so it needs a 2.x version that has both.
- It changes only what is sent. The stored chat keeps everything.
- With a hosted model that bills cached tokens, dropping old content may cost more than it saves. This is made for local servers.

MIT licence.
