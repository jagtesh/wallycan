// Service worker: deliberately tiny. The agent runs in the side panel (panel.html hosts the app).

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// Local model servers (Ollama, LM Studio, llama.cpp) reject requests carrying a
// chrome-extension:// Origin header. Strip it for requests this extension makes to localhost.
async function installLocalhostRule() {
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [1],
      addRules: [{
        id: 1,
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders: [{ header: 'origin', operation: 'remove' }] },
        condition: {
          initiatorDomains: [chrome.runtime.id],
          requestDomains: ['localhost', '127.0.0.1'],
          resourceTypes: ['xmlhttprequest'],
        },
      }],
    });
  } catch (e) {
    console.warn('WallyCan: could not install localhost origin rule', e);
  }
}

// Always-available way into recovery mode, independent of the (self-modifiable) app:
// right-click the toolbar icon.
function installMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'recovery', title: 'Recovery mode (repair, versions, download data)', contexts: ['action'] });
  });
}
chrome.contextMenus.onClicked.addListener((info) => {
  if (info.menuItemId === 'recovery') chrome.tabs.create({ url: chrome.runtime.getURL('panel.html#recovery') });
});

chrome.runtime.onInstalled.addListener(() => { installLocalhostRule(); installMenu(); });
chrome.runtime.onStartup.addListener(installLocalhostRule);
