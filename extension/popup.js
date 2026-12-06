const $ = id => document.getElementById(id);
if (globalThis.CompanionBimOrigin) {
  document.documentElement.lang = 'en';
  document.title = 'BIM sign lookup';
  document.querySelector('h1').textContent = document.title;
  const automatic = globalThis.CompanionBimLiveCaptions;
  const online = globalThis.CompanionBimSentenceOrigin;
  document.querySelector('h1 + p').textContent = automatic ? 'See BIM signing alongside YouTube captions.' : 'Choose a term in YouTube captions to see a BIM sign.';
  $('open').textContent = automatic ? 'Open YouTube BIM signing' : 'Open YouTube BIM lookup';
  $('status').textContent = 'Open a YouTube video to begin.';
  document.querySelector('ol').replaceChildren(...['Turn on captions on a YouTube video.', automatic ? 'Open the panel. Supported captions sign automatically.' : 'Open the panel and choose Look up signs.', 'To look up text on another website, select it and use the right-click menu.'].map(text => {
    const item = document.createElement('li'); item.textContent = text; return item;
  }));
  const [info, accuracy] = document.querySelectorAll('.note');
  info.textContent = globalThis.CompanionBimOffline ? 'BIM signing uses the local library and AI on this computer.'
    : online ? 'Opening BIM signing sends caption text to the demo server. Use it with captions you have permission to share.'
    : automatic ? 'Sentence processing runs on your computer.' : 'Caption lookup runs in your browser. Only the matching motion is downloaded.';
  accuracy.textContent = 'Demo signs are pending BIM user review.';
  const attribution = document.createElement('a');
  attribution.href = globalThis.CompanionBimPilotOrigin
    ? globalThis.CompanionBimPilotOrigin + '/release-index.json' : globalThis.CompanionBimOrigin + '/index.json';
  attribution.target = '_blank';
  attribution.rel = 'noopener noreferrer';
  attribution.textContent = 'Motion credits and licence';
  if (globalThis.CompanionBimPilotOrigin) accuracy.textContent = 'Reviews apply to the dictionary sense and motion version.';
  accuracy.append(' ', attribution);
  document.querySelector('details').hidden = true;
} else {
const settings = await getCompanionSettings();
$('backend').value = settings.backend;
$('token').value = settings.appToken;
if (settings.appToken) $('status').textContent = '后端连接已配置。打开面板后会检查手语模型是否就绪。';
$('save').onclick = async () => {
  try {
    const url = new URL($('backend').value.trim());
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Enter only the backend origin, without a path.');
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname) && url.port === '4318')) throw new Error('Use local port 4318 or a secure HTTPS backend.');
    if (url.protocol === 'https:' && !await chrome.permissions.request({ origins: [`${url.origin}/*`] })) throw new Error('Backend access was not granted.');
    await chrome.storage.local.set({ backend: url.origin, appToken: $('token').value.trim() });
    $('status').textContent = '已保存本机后端设置。';
  } catch (e) { $('status').textContent = e.message; }
};
}
$('open').onclick = async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.url?.startsWith('https://www.youtube.com/watch?')) throw new Error(globalThis.CompanionBimOrigin ? 'Open a YouTube video first.' : '请先切到 YouTube 视频播放页，再点击打开面板。');
    await chrome.tabs.sendMessage(tab.id, { type: 'companion.open' });
    window.close();
  } catch (e) { $('status').textContent = e.message.includes('Receiving end') ? (globalThis.CompanionBimOrigin ? 'Refresh the YouTube video page and try again.' : '请刷新 YouTube 页面后再试。重载扩展后也需要刷新视频页面。') : e.message; }
};
