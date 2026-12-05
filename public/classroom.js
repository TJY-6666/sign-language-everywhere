const byId = id => document.getElementById(id);
const talk = byId('talk'), state = byId('state'), caption = byId('caption');
const avatar = byId('avatar'), keyword = byId('keyword');
let ready = false, playing = false, serial = 0, queue = [];
const clips = new Map();
const language = byId('language');
language.onchange = () => {
  const malay = language.value === 'ms';
  byId('sample').lang = language.value;
  byId('sample').textContent = malay ? '“Buku itu di atas meja.” / “Bola itu di bawah meja.”' : '“The pen is above the book.”';
  caption.textContent = '等待第一句话';
  resetSigns();
};
function motion(action, extra = {}) {
  avatar.contentWindow.postMessage({ target: 'companion.avatar', action, ...extra }, location.origin);
}
function resetSigns() {
  playing = false;
  serial++;
  queue = [];
  keyword.textContent = '待机';
  motion('reset');
}
function nextSign() {
  const item = queue.shift();
  playing = Boolean(item);
  if (!item) return;
  keyword.textContent = item.label;
  motion('load', { clip: item.clip, serial: ++serial });
}
let shownSegment = -1, played = [];
function showCaption(text, segment, final) {
  if (segment !== shownSegment) {
    resetSigns();
    played = [];
    shownSegment = segment;
  }
  caption.replaceChildren();
  const matches = [];
  const malay = language.value === 'ms';
  const tokens = malay ? text.split(/(\bdi\s*(?:atas|bawah)\b|\bsatu\b)/iu) : text.split(/(\b[a-z]+\b)/ig);
  const aliases = { diatas: 'above', dibawah: 'below', satu: 'one' };
  for (const token of tokens) {
    const key = token.toLowerCase();
    const item = clips.get(malay ? aliases[key.replace(/\s+/g, '')] : key);
    if (item) {
      const mark = document.createElement('mark');
      mark.textContent = token;
      caption.append(mark);
      matches.push(item);
    } else caption.append(token);
  }
  const changed = played.some((item, i) => matches[i] !== item);
  if (changed) { resetSigns(); played = []; }
  const startNow = !playing;
  queue.push(...matches.slice(played.length));
  played = matches;
  if (startNow) nextSign();
  state.textContent = final ? '已确认这段字幕，继续听讲中。' : '正在听讲，字幕随语音修订中…';
}
const avatarReady = new Promise((resolve, reject) => {
  addEventListener('message', event => {
    if (event.source !== avatar.contentWindow || event.origin !== location.origin || event.data?.type !== 'companion.avatar') return;
    if (event.data.ready) resolve();
    if (event.data.error) { state.textContent = '角色加载失败：' + event.data.error; reject(Error(state.textContent)); }
    if (event.data.ended === serial) nextSign();
  });
});
avatar.src = '/avatar/index.html';
async function json(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) throw Error((await response.json()).error || '请求失败，请刷新。');
  return response.json();
}
async function prepare() {
  const { entries } = await json('/classroom-assets/index.json');
  await Promise.all(entries.map(async item => {
    const clip = await json('/classroom-assets/clips/' + item.sha256 + '.json');
    for (const alias of item.aliases) clips.set(alias, { label: item.label, clip });
  }));
  if (location.hostname !== '127.0.0.1' || !window.SpeechSDK) throw Error('请打开本机课堂试讲页，并检查 Azure SDK。');
}
Promise.all([avatarReady, prepare()]).then(() => {
  ready = true;
  updateButton();
  state.textContent = '请填写 Azure Speech 免费资源信息，首次使用时允许麦克风。';
}).catch(error => { state.textContent = error.message; });
const region = byId('azure-region'), key = byId('azure-key'), f0 = byId('azure-f0');
let active;
function updateButton() {
  talk.disabled = !ready || !f0.checked || !key.value.trim() || !/^[a-z0-9]+$/.test(region.value.trim());
}
for (const input of [region, key, f0]) input.addEventListener('input', updateButton);
function finish(session, message) {
  if (active !== session) return;
  active = null;
  session.recognizer.close();
  session.audio.close();
  language.disabled = false;
  byId('azure-settings').disabled = false;
  talk.textContent = '开始实时听讲';
  talk.setAttribute('aria-pressed', 'false');
  state.textContent = message;
  updateButton();
}
talk.onclick = () => {
  if (active) {
    const session = active;
    talk.disabled = true;
    session.recognizer.stopContinuousRecognitionAsync(() => finish(session, '听讲已结束。'), () => finish(session, '连接已关闭。'));
    return;
  }
  if (talk.disabled) return;
  const sdk = window.SpeechSDK;
  let audio;
  try {
    const config = sdk.SpeechConfig.fromSubscription(key.value.trim(), region.value.trim());
    config.speechRecognitionLanguage = language.value === 'ms' ? 'ms-MY' : 'en-US';
    audio = sdk.AudioConfig.fromDefaultMicrophoneInput();
    const recognizer = new sdk.SpeechRecognizer(config, audio);
    const session = { recognizer, audio };
    active = session;
    language.disabled = byId('azure-settings').disabled = true;
    resetSigns();
    shownSegment = -1;
    let segment = 0;
    talk.disabled = true;
    state.textContent = '正在连接 Azure 和麦克风…';
    caption.textContent = '等待第一句话';
    recognizer.recognizing = (_, e) => {
      if (active === session && e.result.text) showCaption(e.result.text, segment, false);
    };
    recognizer.recognized = (_, e) => {
      if (active !== session) return;
      if (e.result.reason === sdk.ResultReason.RecognizedSpeech && e.result.text) showCaption(e.result.text, segment, true);
      else { resetSigns(); caption.textContent = '未识别清楚，请再说一次。'; }
      segment++;
    };
    recognizer.canceled = (_, e) => finish(session, e.reason === sdk.CancellationReason.Error ? 'Azure 识别中断，请检查 Key、区域、网络和免费额度。' : '听讲已结束。');
    recognizer.sessionStopped = () => finish(session, '听讲已结束。');
    recognizer.startContinuousRecognitionAsync(() => {
      if (active !== session) return;
      talk.disabled = false;
      talk.textContent = '停止听讲';
      talk.setAttribute('aria-pressed', 'true');
      state.textContent = '正在通过 Azure Speech 实时听讲。';
    }, () => finish(session, '无法开始，请检查麦克风权限、Azure Key 和区域。'));
  } catch {
    if (active) finish(active, 'Azure Speech 启动失败。');
    else { audio?.close(); state.textContent = 'Azure Speech 启动失败。'; }
  }
};
addEventListener('pagehide', () => { if (active) finish(active, '听讲已结束。'); key.value = ''; });
