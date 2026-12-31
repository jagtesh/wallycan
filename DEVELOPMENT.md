# Developing WallyCan

Load the repository root as an [unpacked extension](README.md#quick-start). There is no dependency installation or compilation step. Use a separate Chrome profile for development so changes to the app and test data stay separate from your usual chats.

## Edit and test

The installed app has its own working copy. After adding, moving or removing files under `app/`, run `node scripts/files.mjs` and commit the resulting [file list](app/files.json). For edits to existing files, just reload WallyCan in `chrome://extensions` and reopen the panel. If you see **Using local code**, choose **Use update** to switch to the packaged files.

Use Node.js 24 or newer. Run these checks from the repository root.

```sh
node scripts/files.mjs --check
node tests/run.mjs
node tests/smoke.mjs "/path/to/chrome-for-testing"
```

- The file check compares the factory app inventory against the files on disk. Hidden files are skipped.
- The unit suite covers ZIP handling, model search, diffs, Markdown, streaming, permissions, search ranking and context compaction.
- The smoke suite starts a headless Chrome for Testing or Chromium executable with a temporary profile, a local test page and a fake OpenAI-compatible server. Pass the path to the executable itself. On macOS that is the binary inside the app’s `Contents/MacOS/` directory. The browser must accept `--load-extension`. The suite drives the actual panel page over the DevTools Protocol. It needs no provider keys and makes no live search queries.

For a bug report, include the extension version, browser version, operating system, steps and expected and observed results. Mention any local app changes. Remove private URLs, tokens and chat content before sharing logs. Avoid attaching a profile, backup or full trajectory.

## Package a release

Update `version` in [manifest.json](manifest.json), check the [README](README.md) against the UI and run the checks above. Commit the release files before packaging. The [packaging script](scripts/package.mjs) reads the version and extension files from **Git HEAD**. Uncommitted edits and untracked files stay out of the archive.

```sh
node scripts/package.mjs
```

The output is `dist/wallycan-<version>.zip`. It contains the extension and license with `manifest.json` at the root. Extract the ZIP to an empty directory and pass that directory as the second test argument to verify the packaged files.

```sh
node tests/smoke.mjs "/path/to/chrome-for-testing" "/path/to/extracted-extension"
```

The [GitHub Actions workflow](.github/workflows/checks.yml) runs the inventory check, unit tests, packaging and smoke test on pushes and pull requests. It does not publish releases.

## How the extension starts

| Entry point | Responsibility |
| --- | --- |
| [background.js](background.js) | Opens the panel, registers the recovery menu and removes the Origin header from extension requests to localhost and 127.0.0.1 for local model servers. |
| [panel.html](panel.html) and [host/boot.js](host/boot.js) | Start the packaged host, install updates, supervise the app and open recovery mode. |
| [app-boot.js](app-boot.js) | Load the app’s HTML, CSS and JavaScript into the sandboxed app frame using blob URLs and an import map. |
| [app/js/app.js](app/js/app.js) and [agent.js](app/js/agent.js) | Render the panel, manage conversations, prepare model requests and dispatch tools. |
| [host/bridge.js](host/bridge.js) | Handle requests from the app for extension APIs, storage, network access, debugging and version history. |
| [host/signin.js](host/signin.js) and [host/chatgpt.js](host/chatgpt.js) | Sign in to OpenRouter and ChatGPT, hold the ChatGPT tokens and send requests that use a ChatGPT plan. |
| [runner.js](runner.js) and [host/coderunner.js](host/coderunner.js) | Run browser scripts and skill code in a separate frame. Route tab operations back through the initiating chat. |

On first launch, the host copies the files in [app/](app/) into the extension’s Origin Private File System (OPFS). Subsequent launches compare the packaged tree with the previous factory version. An unmodified copy updates automatically. [host/supersedes.json](host/supersedes.json) lists specific clean local versions whose changes have already been incorporated into the package. Other custom versions stay active until the user chooses an update.

The app has no direct Chrome extension APIs. Its bridge to the host gives it substantial authority. Review changes to the app as carefully as changes to the packaged host.

### Editing the running app

The agent can read, edit and compare its OPFS files with `code_read`, `code_edit`, `code_write` and `code_diff`. Put local style overrides in `css/user.css`, which loads last. Local edits do not modify the Git checkout.

When `app_reload` runs, the host starts a hidden frame and waits up to ten seconds for it to report ready. On success, it records a version, swaps frames and resumes the conversation. On failure, the old frame stays active and receives the error. On a failed cold start, the host attempts to restore the last working version before opening [recovery mode](host/recovery.js).

[host/vcs.js](host/vcs.js) stores blobs, trees and commits. The refs `HEAD`, `good` and `upstream` identify the selected version, last successful start and packaged version. Restoring a version creates another commit. A successful start only establishes that the app booted. Test the changed behavior too.

For diagnostics, `app_logs` captures console output and errors, `app_js` runs code in the interface, `fs_list` and `fs_read` inspect stored files, and `host_read` exposes selected packaged sources.

## Browser and model behavior

- [worktabs.js](app/js/worktabs.js) tracks tab ownership in memory. [tools.js](app/js/tools.js) defines tool schemas and default permissions. [activity.js](app/js/activity.js) gives each tool the plain-language name shown in chats, approvals and settings; the unit suite fails if one is missing. Page interaction uses [chrome.debugger](host/cdp.js). The [WebMCP shim](webmcp-shim.js) records tools registered by a page. Remote MCP connections use [mcp.js](app/js/mcp.js).
- [websearch.js](app/js/websearch.js) collects up to eight visible candidates after a page load of up to 15 seconds. The built-in reader ranks candidates by number with a 48-token output limit and a nine-second deadline. The app attaches original URLs locally. Custom reader instructions receive compact JSON with links and snippets and a 320-token limit. Edited and deleted skills survive upgrades. Deleting `search-results` disables this search path.
- [Built-in skills](app/js/builtin-skills.js) also cover memory, skill creation and app modification. At up to 6,000 characters of note content, memory goes into the prompt in full. Above that threshold the model gets an index and can request individual notes.
- For long chats, [agent.js](app/js/agent.js) trims older tool output and arguments, removes older images and can omit the oldest messages from requests. The saved conversation remains available. **Settings → Agent** sets an approximate character budget.

## Connections

[connections.js](app/js/connections.js) offers the ways to connect. None may need anything installed outside Chrome, or a client secret.

- **Sign-in** opens the provider's page in a tab. Both providers return to a loopback address. [signin.js](host/signin.js) reads that redirect, blocks it with a session rule for the tab and closes the tab, so nothing listens on the port.
- **ChatGPT** uses OpenAI's [plan usage flow for open-source apps](https://developers.openai.com/siwc/token-sharing-open-source). Each install registers its own client. Tokens stay in the host, in IndexedDB. The app sees only the account's email address and sends Chat Completions requests to `chatgpt:/…`, which [responses.js](host/responses.js) translates to the Responses API. That preview has [limits](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations), such as no output cap.
- **OpenRouter** uses its [PKCE flow](https://openrouter.ai/docs/guides/overview/auth/oauth) and stores the resulting API key like any other provider key.
- **Claude, Antigravity and Grok plans** are left out, as checked in December 2026. [Anthropic](https://code.claude.com/docs/en/legal-and-compliance) and [Google](https://antigravity.google/terms) forbid using plan sign-ins in other apps. [Grok's OAuth](https://docs.grok.com/build/agents-window/security/oauth-applications) is limited to selected partners and needs a client secret.

[tests/connections.mjs](tests/connections.mjs) plays both providers in the smoke suite.

## OPFS layout

```text
settings.json                providers, permissions and preferences
conversations/<id>.json      messages, trajectory and usage
index/conversations.json     rebuildable drawer index
skills/<name>.json           instructions and optional code
memory/<name>.md             notes with front matter
widgets/<name>.json          saved widget source and metadata
session.json                 app reload and resume state
app/                         installed working copy
vcs/objects/                 versioned content
vcs/refs.json                version pointers
cache/models-<provider>.json model lists
```

Normal exports are built in [state.js](app/js/state.js). [host/data.js](host/data.js) handles recovery exports and ZIP imports. Keep the two export paths in sync when changing the backup format or adding credential fields.
