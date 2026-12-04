// Service worker: deliberately tiny. The agent itself runs in the side panel page.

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

chrome.runtime.onInstalled.addListener(installLocalhostRule);
chrome.runtime.onStartup.addListener(installLocalhostRule);
