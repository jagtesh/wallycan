# WallyCan

An AI agent that lives in Chrome's side panel and controls the browser directly. No companion app, no build step, no dependencies, no telemetry. Everything it stores stays in the browser's private file system (OPFS).

## Install

1. Open `chrome://extensions`, turn on **Developer mode**.
2. **Load unpacked** → choose this folder.
3. Click the WallyCan toolbar icon (or `Ctrl/Cmd+Shift+Y`) to open the side panel.
4. **Settings → Providers**: paste an OpenRouter key, or point the OpenAI-compatible provider at any server (`https://api.openai.com/v1`, `http://localhost:11434/v1` for Ollama, LM Studio, vLLM, …). Then pick a model from the button under the message box.

Use a model that supports tool calling.

## What it does

| | |
|---|---|
| **Chat** | Streaming agent loop with collapsible tool cards and approval prompts. |
| **Trajectory** | Every model turn, tool call, approval and error of a conversation, with timings and token counts. Downloadable as JSON. |
| **Conversations** | Saved automatically; search, reopen, delete from the ☰ drawer. |
| **Skills** | Procedures the agent saves after working out a repeatable task (instructions + optional runnable code). Listed to the agent at the start of each run; editable, importable, exportable. |
| **Memory** | Durable facts the agent chooses to remember (who you are, preferences, corrections, projects, where things live). Shown to it at the start of every chat; you can read, edit, add and delete entries. Can be switched off in Settings → Agent. |
| **Past conversations** | The agent can list and search earlier chats by text or date (`conversations_search`, `conversation_read`). |
| **Settings** | Providers, per-tool permissions (Allow / Ask first / Off), MCP servers, WebMCP, data export/import. |

### How it controls the browser

- `browser_js` runs model-written JavaScript against the real `chrome.*` extension APIs (tabs, tab groups, windows, bookmarks, history, downloads, sessions…). MV3 forbids `eval` in extension pages, so the code runs in a sandboxed iframe (`sandbox.html`) and each `chrome.*` call is proxied to the side panel over `postMessage` (`js/sandbox-host.js`).
- `page_js`, `click`, `type_text`, `press_key`, `screenshot`, `cdp` go through the DevTools Protocol (`chrome.debugger`), so they work on pages with strict CSP and produce trusted input events. Chrome shows its "debugging this browser" bar while a run is active.
- `page_snapshot` / `read_page` give the model a compact text view of a page with `[ref]` handles.
- **WebMCP**: tools that pages register through `navigator.modelContext` are recorded by a small page script and exposed via `webmcp_list_tools` / `webmcp_call_tool`.
- **MCP**: remote servers over Streamable HTTP (header auth; no OAuth).

### Memory and built-in skills

Memory follows the two-layer pattern used by current assistants: a small set of deliberately saved notes that is always in context, plus on-demand search over full conversation history. Notes are typed (`user`, `feedback`, `project`, `reference`), one topic per file. While memory is small (under ~6,000 characters) the whole text goes into the prompt; beyond that only a name/description index does, and the agent opens entries with `memory_read`.

Two skills are installed on first run and are ordinary, editable skills: `using-memory` (what to save, what not to, how to keep it correct, how to recall past chats) and `creating-skills` (when a procedure deserves a skill, how to structure, parameterize and test it). Delete them and they stay deleted.

### Permissions and safety

Tools that run arbitrary code (`browser_js`, `page_js`, `cdp`, `skill_run`) and MCP tools ask before running by default; "Always in this chat" removes the friction for a conversation, and Settings → Tools changes the defaults. The agent acts with your logged-in sessions, and web pages can contain text written to manipulate an agent — keep "Ask first" on for anything you would not want run unattended.

API keys are stored unencrypted in OPFS on this device. Exports leave them out unless you tick the box.

## Data layout (OPFS)

```
settings.json
conversations/<id>.json     messages + trajectory + usage
index/conversations.json    list for the drawer (rebuilt if missing)
skills/<name>.json
memory/<name>.md             one markdown file per memory, with frontmatter
cache/models-<provider>.json
```

**Settings → Your data → Download everything** produces a zip of the above (minus cache); **Import .zip** merges one back.

## Tests

```
node tests/run.mjs                       # pure modules: zip, search, markdown, message prep
node tests/smoke.mjs <chromium binary>   # loads the extension, drives the real panel against a fake model server
```

The smoke test needs a Chromium / Chrome for Testing build (branded Chrome ignores `--load-extension`).

## Known limits

- `page_snapshot` covers open shadow DOM but not iframes (use `page_js` / `cdp` there).
- `chrome://` pages and the Chrome Web Store cannot be inspected.
- A run stops if the side panel is closed; the conversation up to that point is saved.
- No automatic context compaction beyond trimming old tool output and screenshots.
