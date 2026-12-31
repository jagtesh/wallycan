# WallyCan

WallyCan is a Chrome extension that lets an AI model work in your browser. Ask it to compare pages, fill out a form, or turn a repeated task into a reusable skill. It can also build interactive widgets and change its own side panel, with version history and a separate recovery screen.

Sign in with ChatGPT to use your Plus or Pro plan, or with OpenRouter to pay as you go. You can also use an API key or a model running on your computer. The extension needs no build step, companion app, or WallyCan account.

[Quick start](#quick-start) · [Permissions and privacy](#permissions-and-privacy) · [Backup and recovery](#backup-and-recovery) · [Development](DEVELOPMENT.md) · [Plain-language overview](layman.txt)

> **Before you install**
>
> WallyCan can use your signed-in sessions, read pages, click buttons and run code. Some tools act without asking. Start in a separate Chrome profile with non-sensitive pages and review **Settings → Tools** before your first task.

## Quick start

1. Use desktop Chrome 122 or newer. Clone the repository or extract the extension ZIP into a folder you can keep. Find the folder containing `manifest.json`.
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked** and select that folder.
3. Open WallyCan from the Extensions menu or press **Ctrl+Shift+Y** (**Cmd+Shift+Y** on macOS).
4. On the first screen, connect an AI. Signing in opens a tab that closes by itself when you’re done.
5. Type a message. ChatGPT and OpenRouter start with a suggested model. To change it, click the model name below the message box.

| Connection | What you need |
| --- | --- |
| **Continue with ChatGPT** | A ChatGPT Plus or Pro plan. Requests count toward your plan. You can see usage and set a limit for WallyCan in [ChatGPT settings](https://chatgpt.com/settings/usage). |
| **Continue with OpenRouter** | An [OpenRouter](https://openrouter.ai/) account with credit. It offers Claude, Gemini, Grok and many other models. WallyCan starts with Auto Router, which picks a model for each request. |
| **Use an API key or local server** | An API key for OpenAI, Claude, Gemini or Grok, a running Ollama or LM Studio, or the address of any OpenAI-compatible server. |

Claude, Google AI and Grok **subscriptions** can’t be connected. Those companies don’t currently let apps like WallyCan sign in with them. Use OpenRouter or an API key for their models.

Add, change or remove connections under **Settings → Connections**. Choose a model that supports **streaming and tool calls**. For screenshots or pasted images, use a vision model.

Try a first task on a public page. Open [Example Domain](https://example.com/) and ask *“What’s the heading on this tab, and where does its link go? Don’t follow it.”* Review the tab access prompt. Open **Trajectory** to see which tools ran, their results and any reported token usage.

## Working in the side panel

| View | What you can do |
| --- | --- |
| **Chat** | Send text, paste or drop up to four images, and expand tool calls or reasoning when the model provides it. Copy a reply or code block with its copy button. Use the menu button at the top left to find saved conversations. |
| **Trajectory** | Inspect model requests, approvals, timing, usage and errors. Download the event log or conversation as JSON. |
| **Widgets** | Reopen interactive HTML tools saved from chats. Try *“Build a unit converter for baking temperatures and save it as a widget.”* |
| **Skills** | Edit, import or export procedures with optional JavaScript. Try *“Save those comparison steps as a skill.”* |
| **Memory** | Review, change or delete notes used across chats. The agent can also search past conversations separately. |
| **Settings** (sliders icon) | Manage connections, set tool permissions, manage MCP servers, back up data or open recovery mode. |

### Multiple chats and tabs

While a task runs, the line above the message box shows the current step, the number of tool calls and the elapsed time. After four tool calls in a row, the list folds into one line with a running count and the latest call. Click it to see every step, then click a step for its details. Press **New chat** (the plus button) to start another chat. The conversations drawer shows running chats, approval requests and unsent drafts. Each run keeps its own model and pending messages. **Keep the panel open.** Closing or reloading it stops runs and can discard drafts and queued messages. Saved conversations remain available.

WallyCan opens new working tabs in a background group for each conversation. Page tools check which chat owns a tab and decline to act on a working tab while you’re viewing it. Switch away to let the chat use it again. To work on an existing tab, ask for that page explicitly. Page access needs approval for the turn and again if the URL changes. Tab ownership lasts for the panel session.

- **Pause** holds streamed output and new actions. **Resume** continues. A request already sent to a site or provider can still finish.
- Type a follow-up to reveal **Steer** and **Queue**. Steer interrupts the current plan. Queue or Enter sends the message after the current turn.
- **Stop** cancels the run and clears pending messages. **Retry** after a failed model request preserves completed tool results and discards the partial answer. Queued messages wait for a successful retry.

### Search and integrations

Web search opens Google by default. Ask for DuckDuckGo or Brave to switch engines. A separate request to your model ranks visible results without the rest of the conversation, memory or tools. The built-in reader returns up to five links. If it times out, WallyCan uses page order. Consent screens, redirects and challenges can prevent results. See **Trajectory → Search reader** for details.

Under **Settings → MCP**, add a remote [Model Context Protocol](https://modelcontextprotocol.io/) server using Streamable HTTP and optional headers. OAuth sign-in is unsupported. WebMCP detection is enabled by default and lets WallyCan discover tools that websites expose through `navigator.modelContext`.

## Permissions and privacy

WallyCan stores chats, memory, widgets, skills, settings and app versions in the extension’s private file system in your Chrome profile. There is no WallyCan backend or built-in analytics. **Your model and the services you use can receive browser data.**

- **Model requests** include chat context, custom instructions, the active tab ID and lists of available skills and widgets. With memory enabled, requests also include saved notes or their index. Tool results can include URLs, page text, screenshots, past chats and other sensitive data.
- **Tab access** and **tab listing** are separate. By default, `tabs_list` can return titles and URLs across windows without a page access prompt. Set it to **Ask first** or **Off** to limit this tool.
- **Other connections** include sites you visit, search engines, enabled MCP servers and requests made by scripts or widgets. Optional Google-hosted fonts load when selected. Using a local model still allows those connections.
- **Credentials** are stored unencrypted in the browser profile. Treat backups, trajectories, imported skills and custom app code as sensitive. Only load code and backups you trust.

The extension requests broad site and browser permissions for page control, scripts, tab groups, bookmarks, history, downloads and session data. Chrome may display a debugging banner during page interaction. Internal Chrome pages and the Chrome Web Store are restricted. Page snapshots cover open shadow DOM and omit iframe contents.

**Settings → Tools** groups tools by what they can do and offers **Allow**, **Ask first** and **Off** for each. Browser and page scripts, runnable skills, raw debugger commands, app code changes and remote MCP tool calls ask by default. Other tools, including clicks, typing, search, widgets and page-provided WebMCP calls, can run automatically. Read each approval carefully. A page can contain instructions designed to mislead a model. Approved scripts and modified app code can exercise broad browser access.

The **Ask for every action** preset leaves read tools such as `tabs_list` unchanged. Review those separately. **Always in this chat** approves future calls to that tool in the conversation. App edits and tab access prompts do not offer this shortcut.

**Settings → Agent** controls long-term memory and screenshot sharing. Turning memory off skips memory prompts and tools for new runs. It leaves saved notes, conversation search and other file tools available. Turning screenshot sharing off still lets you attach images yourself.

## Backup and recovery

Use **Settings → Your data → Download everything (.zip)** before moving folders, removing the extension or trying major changes. The default backup includes app code and version history. It omits the model cache and your ChatGPT sign-in, and blanks provider keys, extra headers and MCP headers in settings. Anything pasted into chats, notes, URLs or code can remain in the ZIP.

**Import .zip** merges data and can replace matching records and settings. To restore the app code and its history from a trusted backup, use recovery mode.

- **Update an unpacked install** by replacing the extension files in the same folder, clicking **Reload** in `chrome://extensions` and reopening the panel. Wait for active chats to finish first.
- **Keep customizations** by choosing **Keep local code** when the **Using local code** notice appears. Ask WallyCan to merge the packaged changes when ready. **Use update** saves the current code in history and restarts with the packaged version. Unmodified installations update automatically.
- **Repair a broken panel** by right-clicking the toolbar icon and choosing **Recovery mode**. Try **Restore last working version** or **Reset code to factory**. Both change the app code and keep saved chats and settings. You can also open recovery from **Settings → App code**.

## Development

The source tree loads directly in Chrome. With Node.js 24 or newer, run the following from the repo root.

```sh
node scripts/files.mjs --check
node tests/run.mjs
node tests/smoke.mjs "/path/to/chrome-for-testing"
```

See the [developer guide](DEVELOPMENT.md) for the host and app architecture, storage layout, browser tests and release packaging.

## License

[BSD 3-Clause](LICENSE) © 2026 Jagtesh Chadha.
