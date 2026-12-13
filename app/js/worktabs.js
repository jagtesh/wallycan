// Tab IDs are session-local. Never recover ownership by group title.
import * as cdp from './cdp.js';
import { activeTabId, rpc } from './host.js';

const groups = new Map();

function ownerOf(id) {
  for (const [owner, group] of groups) if (group.ids.has(id)) return owner;
}

async function ownedTabs(run) {
  const group = groups.get(run.conv.id);
  if (!group) return [];
  const tabs = (await chrome.tabs.query({ groupId: group.id })).filter((t) => group.ids.has(t.id));
  group.ids = new Set(tabs.map((t) => t.id));
  if (!tabs.length) groups.delete(run.conv.id);
  return tabs;
}

export async function openBackground(run, url) {
  const action = run.action;
  const tabs = await ownedTabs(run);
  const group = groups.get(run.conv.id);
  await run.actionCheckpoint(action);
  const tab = await chrome.tabs.create({ url, active: false, ...(tabs.length ? { windowId: tabs[0].windowId } : {}) });
  const id = await chrome.tabs.group({ tabIds: [tab.id], ...(group ? { groupId: group.id } : {}) });
  if (group) group.ids.add(tab.id);
  else {
    groups.set(run.conv.id, { id, ids: new Set([tab.id]) });
    await chrome.tabGroups.update(id, { title: 'WallyCan · ' + run.conv.title.slice(0, 32), color: 'blue' });
  }
  await run.actionCheckpoint(action);
  run.working = true;
  run.tabId = tab.id;
  return tab.id;
}

async function confirmAccess(run, name, args) {
  const action = run.action;
  if (!run.ui.approve || run.approval) throw new Error('User approval required for ' + name);
  const answer = await run.ui.approve({ name, args, tool: { risk: 'tab' } });
  run.log('approval', { name, answer });
  await run.actionCheckpoint(action);
  if (answer !== 'once') throw new Error('User declined ' + name);
}

// Recheck after pauses, including those between locating a field and typing.
async function checkedTab(run, id) {
  const action = run.action;
  for (;;) {
    await run.actionCheckpoint(action);
    const tab = await chrome.tabs.get(id);
    if (run.paused) continue;
    await run.actionCheckpoint(action);
    const owner = ownerOf(id);
    if (owner && owner !== run.conv.id) throw new Error('Tab belongs to another conversation.');
    if (owner && groups.get(owner).id !== tab.groupId) throw new Error('Tab left the working group.');
    return { tab, owned: !!owner };
  }
}

export async function backgroundTab(run, id) {
  const { tab, owned } = await checkedTab(run, id);
  if (!owned || tab.active) throw new Error('This tab is no longer a background tab of this conversation.');
  return tab;
}

export async function targetTab(run, explicit, recheck = false) {
  const id = explicit ?? run.tabId;
  if (!Number.isInteger(id)) throw new Error('Use navigate first or specify the requested user tabId.');
  const { tab, owned } = await checkedTab(run, id);
  if (owned && tab.active) throw new Error('The user is viewing this working tab. Wait or open a new background tab.');
  if (!owned) {
    if (run.working && id === run.tabId) throw new Error('Tab left the working group.');
    if (!tab.url || tab.pendingUrl) throw new Error('Wait for the requested page to finish loading.');
    if (run.userTabs.get(id) !== tab.url) {
      if (recheck || explicit == null) throw new Error('User tab changed. Request the specific tab again.');
      await confirmAccess(run, 'use this tab for this turn', { tabId: id, title: tab.title, url: tab.url });
      const current = await checkedTab(run, id);
      if (current.owned || current.tab.url !== tab.url || current.tab.pendingUrl) throw new Error('Tab changed during approval.');
      run.userTabs.set(id, tab.url);
    }
  }
  run.working = owned;
  run.tabId = id;
  return id;
}

export async function manageTabs({ action, tabId }, { run }) {
  const tabs = await ownedTabs(run);
  if (action === 'list') return tabs.map(({ id, title, url }) => ({ id, title, url, selected: id === run.tabId }));
  if (!tabs.some((t) => t.id === tabId)) throw new Error('Choose a tab belonging to this conversation.');
  await backgroundTab(run, tabId);
  if (action === 'select') { run.tabId = tabId; run.working = true; }
  else if (action === 'close') {
    await chrome.tabs.remove(tabId);
    if (run.tabId === tabId) run.tabId = tabs.find((t) => t.id !== tabId)?.id;
  } else throw new Error('Unknown tab action');
  return { selected: run.tabId ?? null };
}

export function checkProtocol(method) {
  if (/^(Target|Browser|SystemInfo)\.|^Page\.(bringToFront|close|crash)$|^Emulation\.setFocusEmulationEnabled$/.test(method)) {
    throw new Error('Use the tab tools for browser-wide actions.');
  }
}

// The runner sends browser operations back to the initiating conversation.
// A general script approval does not grant access to the user's active page.
export async function scriptAction(run, kind, m) {
  await run.actionCheckpoint();
  if (kind === 'activeTab') return chrome.tabs.get(await activeTabId());
  if (kind === 'cdp' || kind === 'pageEval') {
    if (kind === 'cdp') checkProtocol(m.method);
    const action = run.action;
    const tabId = m.tabId ?? run.tabId ?? await activeTabId();
    await run.actionCheckpoint(action);
    const id = await targetTab(run, tabId);
    return kind === 'cdp' ? cdp.send(id, m.method, m.params) : cdp.evaluate(id, `(async () => {\n${m.code}\n})()`);
  }
  if (kind !== 'chrome') throw new Error('Unknown browser operation');
  const { path, args = [] } = m;
  const op = path.join('.');
  if (op === 'tabs.create') return chrome.tabs.get(await openBackground(run, args[0]?.url || 'about:blank'));
  if (['tabs.update', 'tabs.reload', 'tabs.goBack', 'tabs.goForward'].includes(op)) {
    const explicit = Number.isInteger(args[0]);
    const opts = args[explicit ? 1 : 0];
    if (opts?.active || opts?.highlighted || opts?.selected) throw new Error('Do not activate tabs in background scripts.');
    const id = await targetTab(run, explicit ? args[0] : run.tabId);
    return rpc('chrome', { path, args: explicit ? args : [id, ...args] });
  }
  if (['tabs.remove', 'tabs.group', 'tabs.ungroup', 'tabs.move'].includes(op)) {
    const ids = [op === 'tabs.group' ? args[0].tabIds : args[0]].flat();
    if (!ids.length || ids.some((id) => !Number.isInteger(id))) throw new Error('Specify tab IDs.');
    for (const id of ids) {
      const owner = ownerOf(id);
      if (owner && owner !== run.conv.id) throw new Error('Tab belongs to another conversation.');
    }
    if (op === 'tabs.group' && [...groups.values()].some((g) => g.id === args[0].groupId)) throw new Error('Use navigate to add working tabs.');
    await confirmAccess(run, op, { args });
    for (const id of ids) {
      const { tab, owned } = await checkedTab(run, id);
      if (owned && tab.active) throw new Error('The user is viewing this working tab.');
    }
  } else if (['tabGroups.update', 'tabGroups.move'].includes(op)) {
    for (const [owner, group] of groups) {
      if (group.id === args[0] && owner !== run.conv.id) throw new Error('Group belongs to another conversation.');
    }
    await confirmAccess(run, op, { args });
  } else if (!/^(tabs\.(query|get|getCurrent|getZoom|detectLanguage)|tabGroups\.(get|query)|windows\.(get|getAll|getCurrent|getLastFocused)|sessions\.(getRecentlyClosed|getDevices))$/.test(op)) {
    throw new Error('Use pageEval, cdp or the dedicated tab tools for this action.');
  }
  return rpc('chrome', { path, args });
}
