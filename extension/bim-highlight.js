function showBimReadingLookup(frameUrl, selectedText) {
  const id = 'sign-language-everywhere-reading-lookup';
  document.getElementById(id)?.dispatchEvent(new Event('bim-close-lookup'));
  const previousFocus = document.activeElement;
  const selection = document.getSelection();
  const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0).cloneRange() : null;
  const host = document.createElement('div');
  host.id = id;
  Object.assign(host.style, {
    position: 'fixed', zIndex: '2147483647', right: '12px', bottom: '12px',
    width: 'min(760px, calc(100vw - 24px))', height: 'min(690px, calc(100vh - 24px))',
    display: 'block', overflow: 'hidden', background: '#f3f4ed', border: '1px solid #c4d3c9', borderRadius: '12px',
  });
  const panel = host.attachShadow({ mode: 'closed' });
  const bar = document.createElement('div');
  Object.assign(bar.style, {
    boxSizing: 'border-box', height: '42px', padding: '5px 10px 5px 12px', display: 'flex',
    alignItems: 'center', justifyContent: 'space-between', background: '#e6ede2', color: '#153937', font: '600 14px/1.4 system-ui,sans-serif',
  });
  const heading = document.createElement('span');
  heading.textContent = 'BIM sign lookup';
  const closeButton = document.createElement('button');
  closeButton.type = 'button';
  closeButton.textContent = 'Close';
  Object.assign(closeButton.style, {
    border: '1px solid #889e92', borderRadius: '5px', background: '#fff', color: '#153937', cursor: 'pointer', font: 'inherit', padding: '4px 11px',
  });
  const frame = document.createElement('iframe');
  frame.title = 'BIM sign lookup for the selected text';
  const origin = new URL(frameUrl).origin;
  frame.style.cssText = 'display:block;width:100%;height:calc(100% - 42px);border:0';
  function close() {
    removeEventListener('message', onMessage);
    host.remove();
    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    if (range && selection && selection.isCollapsed && range.startContainer.isConnected && range.endContainer.isConnected) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
  }
  function onMessage(event) {
    if (event.origin !== origin || event.source !== frame.contentWindow) return;
    if (event.data?.type === 'bim.reading-ready') frame.contentWindow.postMessage({ type: 'bim.reading-selection', text: selectedText }, origin);
    if (event.data?.type === 'bim.close-reading-lookup') close();
  }
  host.addEventListener('bim-close-lookup', close, { once: true });
  host.addEventListener('keydown', event => { if (event.key === 'Escape') close(); });
  closeButton.addEventListener('click', close);
  addEventListener('message', onMessage);
  frame.src = frameUrl;
  bar.append(heading, closeButton);
  panel.append(bar, frame);
  document.documentElement.append(host);
  closeButton.focus({ preventScroll: true });
}

if (globalThis.CompanionBimOrigin && chrome.contextMenus && chrome.scripting) {
  const menuId = 'bim-reading-lookup';
  chrome.runtime.onInstalled.addListener(() => {
    chrome.contextMenus.create({ id: menuId, title: 'Look up a BIM sign', contexts: ['selection'], documentUrlPatterns: ['http://*/*', 'https://*/*'] },
      () => { void chrome.runtime.lastError; });
  });
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    const text = info.selectionText;
    if (info.menuItemId !== menuId || info.editable || !tab?.id || typeof text !== 'string' || !text.trim() || text.length > 4000) return;
    const target = { tabId: tab.id, ...(info.frameId ? { frameIds: [info.frameId] } : {}) };
    void chrome.scripting.executeScript({ target, func: showBimReadingLookup, args: [chrome.runtime.getURL('reading-lookup.html'), text] })
      .catch(() => {});
  });
}
