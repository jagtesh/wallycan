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

## Architecture: a thin host and a self-modifiable app

```
panel.html + host/     immutable host: bootstrap, supervisor, bridge, versions, recovery
app.html + app-boot.js loader inside the sandboxed app frame
runner.html + runner.js sandbox for model-written code (browser_js, skill code)
app/                   factory copy of the app (UI, agent loop, tools, prompts, styles)
```

MV3 forbids extension pages from running code that is not in the package, with one exception: a manifest **sandbox page**. So the app does not run in the extension page at all:

1. **Bootstrap** (`host/boot.js`). On first run the packaged `app/` is unpacked into OPFS (`app/`) and recorded as the first version. On later runs nothing is unpacked; the app is loaded from OPFS.
2. **Load**. The host reads the files from OPFS and hands them to a sandboxed frame, where `app-boot.js` turns them into ES modules (blob URLs behind an import map) and runs `js/app.js`. The sandbox has no `chrome.*`, storage or cross-origin network of its own; everything goes through `HOST.rpc()` to the host (`host/bridge.js`).
3. **Supervise**. The app must report ready within 10 s. If it does not, the failed tree is saved as a version, the last working version is restored and started; if that fails too, recovery mode opens.
4. **Self-modification**. The agent edits files under `app/` in OPFS (`code_read`, `code_edit`, `code_write`, `code_diff`, …) and calls `app_reload`. The new code starts in a second, hidden frame while the old one keeps running. Healthy → it is committed as a version, swapped in, and the same conversation, view and draft are restored and the agent run continues. Not healthy → the frame is discarded and the still-running agent gets the error as a tool result.
5. **Versions** (`host/vcs.js`). A small git-like store in OPFS: content-addressed blobs, trees and commits, with `HEAD`, `good` (last version that started) and `upstream` (factory). Log, diff, restore; restoring adds a commit, so nothing is ever lost.
6. **Recovery mode** (`host/recovery.js`). Part of the host, so it works whatever state the app code is in: restore any version, reset code to factory, download everything, restore from a backup zip, and a minimal repair assistant that can read/edit the app files and test-start them. Open it from Settings → App code, by right-clicking the toolbar icon, or at `panel.html#recovery`.

Styles: `app/css/user.css` is loaded after `app.css`; the agent is told to put restyling there.

**Extension updates.** If the packaged `app/` changes and the local copy was never modified, it is replaced. If it was modified, the local code is kept and the new factory code is recorded beside it (`upstream`); the agent can diff and merge it on request.

**Developing.** After editing files under `app/`, run `node scripts/files.mjs` (regenerates `app/files.json`) and reload the extension. If your installed copy has self-modifications, your disk edits arrive as "update available" rather than replacing them; use recovery → "Reset code to factory" to take them. The exception: if the installed version's commit id is listed in `host/supersedes.json` (meaning the packaged `app/` was built from that version, e.g. from an export), the host moves straight to the packaged code.

**Self-observation.** The agent can see itself with `app_logs` (console and uncaught errors of the app frame), `app_js` (run code in its own interface), `fs_list` / `fs_read` (its stored files, API keys redacted) and `host_read` (the immutable host source and the rpc kinds it answers).

**Things to know.**
- The sandbox is a way to run mutable code, not a security boundary: the app has the same access to the browser as before. Self-modifying tools always ask, show the change, and have no "always allow".
- This works as a packed extension, but the Chrome Web Store's rule that all logic ships in the package makes a self-modifying extension unlikely to pass review. Self-distribution is unaffected.

### How it controls the browser

- `browser_js` runs model-written JavaScript against the real `chrome.*` extension APIs (tabs, tab groups, windows, bookmarks, history, downloads, sessions…). The code runs in its own sandboxed frame (`runner.html`) and each `chrome.*` call is proxied to the host (`host/coderunner.js`).
- `page_js`, `click`, `type_text`, `press_key`, `screenshot`, `cdp` go through the DevTools Protocol (`chrome.debugger`), so they work on pages with strict CSP and produce trusted input events. Chrome shows its "debugging this browser" bar while a run is active.
- `page_snapshot` / `read_page` give the model a compact text view of a page with `[ref]` handles.
- **WebMCP**: tools that pages register through `navigator.modelContext` are recorded by a small page script and exposed via `webmcp_list_tools` / `webmcp_call_tool`.
- **MCP**: remote servers over Streamable HTTP (header auth; no OAuth).

### Memory and built-in skills

Memory follows the two-layer pattern used by current assistants: a small set of deliberately saved notes that is always in context, plus on-demand search over full conversation history. Notes are typed (`user`, `feedback`, `project`, `reference`), one topic per file. While memory is small (under ~6,000 characters) the whole text goes into the prompt; beyond that only a name/description index does, and the agent opens entries with `memory_read`.

Three skills are installed on first run and are ordinary, editable skills: `using-memory` (what to save, what not to, how to keep it correct, how to recall past chats) `creating-skills` (when a procedure deserves a skill, how to structure, parameterize and test it), and `modifying-yourself` (file layout, the edit → diff → reload → verify loop, and the rules that keep it from breaking itself). Delete them and they stay deleted.

### Permissions and safety

Tools that run arbitrary code (`browser_js`, `page_js`, `cdp`, `skill_run`), tools that change the app's own code, and MCP tools ask before running by default; "Always in this chat" removes the friction for a conversation, and Settings → Tools changes the defaults. The agent acts with your logged-in sessions, and web pages can contain text written to manipulate an agent — keep "Ask first" on for anything you would not want run unattended.

API keys are stored unencrypted in OPFS on this device. Exports leave them out unless you tick the box.

## Data layout (OPFS)

```
settings.json
conversations/<id>.json     messages + trajectory + usage
index/conversations.json    list for the drawer (rebuilt if missing)
skills/<name>.json
memory/<name>.md             one markdown file per memory, with frontmatter
session.json                what to restore after the app reloads itself
app/                        the app's code (working tree)
vcs/objects/…, vcs/refs.json  its version history
cache/models-<provider>.json
```

**Settings → Your data → Download everything** produces a zip of the above (minus cache), including the app code and its history unless you untick it; **Import .zip** merges data back. Code is only restored from a zip in recovery mode.

## Tests

```
node tests/run.mjs                       # pure modules: zip, search, diff, markdown, message prep
node tests/smoke.mjs <chromium binary>   # loads the extension, drives the real panel against a fake model server
```

The smoke test needs a Chromium / Chrome for Testing build (branded Chrome ignores `--load-extension`).

## Known limits

- `page_snapshot` covers open shadow DOM but not iframes (use `page_js` / `cdp` there).
- `chrome://` pages and the Chrome Web Store cannot be inspected.
- A run stops if the side panel is closed; the conversation up to that point is saved.
- No automatic context compaction beyond trimming old tool output and screenshots.
