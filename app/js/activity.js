// Plain-language names for what the agent does, shared by tool cards, approvals and the status line.
// [icon, what it does ("read a page"), what it is doing now ("Reading a page")]
const ACTIONS = {
  tabs_list: ['tabs', 'list open tabs', 'Listing open tabs'],
  web_search: ['search', 'search the web', 'Searching the web'],
  agent_tabs: ['tabs', 'manage its working tabs', 'Managing working tabs'],
  navigate: ['globe', 'open a page', 'Opening a page'],
  page_snapshot: ['page', 'find the controls on a page', 'Finding controls on the page'],
  read_page: ['page', 'read a page', 'Reading a page'],
  screenshot: ['camera', 'take a screenshot', 'Taking a screenshot'],
  click: ['pointer', 'click', 'Clicking'],
  type_text: ['keyboard', 'type text', 'Typing'],
  press_key: ['keyboard', 'press a key', 'Pressing a key'],
  page_js: ['code', 'run a script on a page', 'Running a page script'],
  browser_js: ['code', 'run a browser script', 'Running a browser script'],
  cdp: ['code', 'send a debugger command', 'Sending a debugger command'],
  webmcp_list_tools: ['plug', 'look for tools offered by a page', 'Looking for page tools'],
  webmcp_call_tool: ['plug', 'use a tool offered by a page', 'Using a page tool'],
  skill_list: ['skill', 'list skills', 'Listing skills'],
  skill_read: ['skill', 'read a skill', 'Reading a skill'],
  skill_save: ['skill', 'save a skill', 'Saving a skill'],
  skill_run: ['skill', 'run a skill', 'Running a skill'],
  skill_delete: ['skill', 'delete a skill', 'Deleting a skill'],
  memory_list: ['memory', 'list saved memories', 'Listing memories'],
  memory_read: ['memory', 'read a memory', 'Reading a memory'],
  memory_write: ['memory', 'save a memory', 'Saving a memory'],
  memory_delete: ['memory', 'delete a memory', 'Deleting a memory'],
  widget_show: ['widget', 'show a widget', 'Building a widget'],
  widget_list: ['widget', 'list saved widgets', 'Listing widgets'],
  widget_get: ['widget', 'open a saved widget', 'Opening a widget'],
  widget_update: ['widget', 'change a widget', 'Changing a widget'],
  widget_inspect: ['widget', 'test a widget', 'Testing a widget'],
  widget_delete: ['widget', 'delete a widget', 'Deleting a widget'],
  conversations_search: ['history', 'search past chats', 'Searching past chats'],
  conversation_read: ['history', 'read a past chat', 'Reading a past chat'],
  code_list: ['code', 'list its own code files', 'Listing its code'],
  code_read: ['code', 'read its own code', 'Reading its code'],
  code_edit: ['code', 'edit its own code', 'Editing its code'],
  code_write: ['code', 'write one of its own code files', 'Writing its code'],
  code_delete: ['code', 'delete one of its own code files', 'Deleting a code file'],
  code_diff: ['code', 'compare versions of its code', 'Comparing its code'],
  code_history: ['history', 'list versions of its code', 'Listing code versions'],
  code_restore: ['history', 'restore a version of its code', 'Restoring a code version'],
  app_js: ['code', 'run a script in this panel', 'Running a panel script'],
  app_logs: ['code', 'read the panel’s logs', 'Reading the panel’s logs'],
  fs_list: ['page', 'list its stored files', 'Listing stored files'],
  fs_read: ['page', 'read a stored file', 'Reading a stored file'],
  host_read: ['code', 'read the extension’s source', 'Reading extension source'],
  app_reload: ['retry', 'restart with its new code', 'Restarting with new code'],
};

/** { icon, does, doing, title } for a tool name. MCP and future tools fall back to their own name. */
export function describe(name) {
  const [icon, does, doing] = ACTIONS[name] || ['plug', `use ${name}`, `Using ${name}`];
  return { icon, does, doing, title: does[0].toUpperCase() + does.slice(1) };
}

/** Why a tool call has no normal result, or '' when it succeeded. */
export function outcome(result) {
  if (!result?._error) return '';
  if (/^Error: the user declined/.test(result.content)) return 'Declined';
  return /^(Not run|Error: (stopped by|skipped|interrupted|action interrupted))/i.test(result.content) ? 'Stopped' : 'Failed';
}

const LONG_TEXT = 280; // more than a passing remark: an answer, which must stay visible

/**
 * Runs of tool calls with nothing between them but short remarks and screenshots.
 * Returns [{ items: [message], calls: [{ call, result }], total }].
 * Widget calls count towards `total` only, because a widget is shown as itself.
 */
export function groupSteps(messages) {
  const groups = [];
  let group = null;
  for (const m of messages) {
    if (m.role === 'tool') { // some servers reuse call ids, so match the nearest unanswered call
      const c = group?.calls.findLast((x) => x.call.id === m.tool_call_id && !x.result);
      if (c && m._widget) group.calls.splice(group.calls.indexOf(c), 1);
      else if (c) c.result = m;
      continue;
    }
    if (m._synthetic) { group?.items.push(m); continue; }
    if (!m.tool_calls?.length) { group = null; continue; }
    if (!group || (m.content || '').length > LONG_TEXT) groups.push(group = { items: [], calls: [], total: 0 });
    group.items.push(m);
    group.total += m.tool_calls.length;
    for (const call of m.tool_calls) group.calls.push({ call, result: undefined });
  }
  return groups;
}

/** The most telling argument of a call, on one line. */
export function argPreview(argsText) {
  try {
    const a = JSON.parse(argsText || '{}');
    const v = a.url ?? a.query ?? a.text ?? a.title ?? a.name ?? a.path ?? a.key ?? a.method ?? a.action ?? a.code ?? '';
    return String(v).replace(/^https?:\/\/(www\.)?/, '').replace(/\s+/g, ' ').slice(0, 90);
  } catch { return ''; }
}
