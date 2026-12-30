# opencode-prefix-cache

An [OpenCode](https://github.com/anomalyco/opencode) plugin that drops old screenshots and old tool output from what the model is sent, without making a local model server read the whole chat again.

A local server (llama.cpp and the like) keeps the last request in memory and only reads what comes after the first difference. Trimming history changes the past, so a careless trim costs a full re-read: minutes, on a long chat. This plugin trims so that the difference stays near the end:

- **The summary gets the same trim as every other request.** OpenCode builds its compaction request separately. A plugin that trims only normal steps sends a different history there, and the server starts over just when the chat is at its longest.
- **Pictures go as soon as a newer one has been answered**, so the change sits a step or two back.
- **Long texts go in batches**, so most requests change nothing old at all.
- **`reach` caps how far back a change may land**, for models that can only step back a little (sliding-window attention, recurrent layers). What is already too far back stays whole for good.
- **Nothing the model has not answered yet is touched.** Five files read in one step all arrive whole.
- **Optional loopback image server.** Keeps surviving images out of OpenCode's 25 MiB inline base64 eviction cap by rewriting them to short immutable `http://127.0.0.1` URLs for local servers that can fetch loopback images.

## Install and configure

Use an OpenCode 2.x release with both the `context` and `compaction` hooks. Clone the plugin into a directory you plan to keep. The plugin runs directly from the checkout. You can skip `npm install`.

```sh
git clone https://github.com/Stickman803/opencode-prefix-cache.git
```

In `opencode.jsonc`, add the plugin as shown below. If you already have a `plugins` array, append just the object inside the brackets. Set `package` to the absolute path of the cloned directory and replace `my-local-server` with your provider ID. On Windows, use forward slashes in the path, for example `C:/plugins/opencode-prefix-cache`.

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

Restart OpenCode. With these settings, only the named provider gets shorter requests. The plugin keeps the newest picture and the two most recent long `read` results in full.

| Option | Default | What it controls |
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
| `loopbackImages` | `false` | opt-in: serve surviving images over a local loopback HTTP server and rewrite inline base64 data to short immutable URLs |
| `loopbackProviders` | `[]` | provider IDs eligible for loopback URL rewriting when `loopbackImages` is enabled; empty means every provider the plugin runs on |
| `loopbackMaxEntries` | `256` | maximum unique images kept in the in-memory SHA-256 LRU cache |

A cut result ends with a note saying so, and a dropped picture leaves one, so the model can look again.

## Opt-in loopback image server

OpenCode v2.4.1 enforces a hardcoded 25 MiB cap (`ise()`) on inline base64 image data. In long image-heavy sessions, hitting that cap silently evicts earlier images mid-session, which shifts the prompt prefix and invalidates a local LLM server's KV cache.

When `loopbackImages` is enabled, surviving images (after `trim()` runs) are stored in a zero-dependency in-memory HTTP server bound strictly to `127.0.0.1` and rewritten from multi-megabyte base64 blobs to ~120-byte content-addressed URLs:

```text
http://127.0.0.1:<port>/<secret>/<sha256>.<ext>
```

Both `context` and `compaction` requests receive the exact same URLs for the same image bytes, preserving KV prefix-cache stability without counting megabytes of base64 toward OpenCode's inline cap. This is useful for local inference servers that can fetch `http://127.0.0.1` image URLs (such as llama.cpp, Strata, Forge, vLLM, and SGLang).

It is **off by default** so cloud providers that cannot reach `127.0.0.1` keep receiving inline base64 data unchanged.

Enable it in `opencode.jsonc`:

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode-prefix-cache",
      "options": {
        "providers": ["my-local-server"],
        "loopbackImages": true,
        "loopbackMaxEntries": 256
      }
    }
  ]
}
```

If you trim for both local and cloud providers, restrict rewriting to local providers with `loopbackProviders`:

```jsonc
{
  "options": {
    "providers": ["my-local-server", "anthropic"],
    "loopbackImages": true,
    "loopbackProviders": ["my-local-server"]
  }
}
```

You can also opt in with the environment variable `OPENCODE_PREFIX_CACHE_LOOPBACK_IMAGES=1` (or `true`). An explicit `loopbackImages: false` in `options` overrides the environment variable.

You can also import the standalone server directly via `opencode-prefix-cache/image-server`.

### Security model

- **Loopback only:** binds strictly to `127.0.0.1` on an OS-assigned ephemeral port (`0`), started lazily only when a surviving message contains a supported image.
- **Per-process secret:** every path includes a random 128-bit hex token verified with `crypto.timingSafeEqual`.
- **Minimal surface:** accepts only `GET` and `HEAD`; wrong secrets, unknown hashes, query strings, traversal attempts, and all other HTTP methods return `404`.
- **Strict MIME allowlist:** only `image/png`, `image/jpeg`, `image/webp`, and `image/gif` are accepted and served (SVG and other types are left untouched). Responses include `Cache-Control: immutable, max-age=86400` and `X-Content-Type-Options: nosniff`.
- **Bounded memory & clean exit:** deduplicated by SHA-256 inside an LRU map capped at `loopbackMaxEntries`; `server.unref()` ensures the listener never keeps Node alive on exit.

## What was measured

`npm run test:opencode` runs the real OpenCode against a stand-in server and compares the raw request bodies. With OpenCode 2.4.1 and 2.6.7 on Windows, at the moment it asks for its summary:

| | Summary request already in the server's cache |
|---|---|
| this plugin, old pictures dropped | 95% |
| this plugin, old reads cut as well | 84 to 85% |
| the same trim on normal steps only | 9 to 10% |

That is the share of message bytes identical to the request before, which is what a prefix cache can reuse. It is not a timing on a real model. The summary request was byte for byte the next normal step plus the summary prompt in every run with the plugin.

`npm test` runs the unit tests, including the loopback image server tests and 4,500 requests from random chats in which no change ever lands further back than `reach`.

## Limits

- It uses OpenCode's `context` and `compaction` session hooks, so it needs a 2.x version that has both.
- It changes only what is sent. The stored chat keeps everything.
- With a hosted model that bills cached tokens, dropping old content may cost more than it saves. This is made for local servers.
- Only enable `loopbackImages` for providers whose inference server runs on the same machine and can fetch `http://127.0.0.1` image URLs.

MIT licence.
