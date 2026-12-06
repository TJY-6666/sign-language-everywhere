import { bimSenses, resolveBimQuery, sentenceTerms } from './bim-terms.js';
import { requestBimSentence, sentenceProblem } from './bim-sentence.js';

const byId = id => document.getElementById(id);
const talk = byId('talk'), state = byId('state'), caption = byId('caption');
const trySample = byId('try-sample');
const signCaption = byId('sign-caption');
const avatar = byId('avatar'), keyword = byId('keyword');
let ready = false, playing = false, serial = 0, queue = [];
const clips = new Map();
const index = { ids: new Map(), aliases: new Map() };
const language = byId('language');
language.onchange = () => {
  const malay = language.value === 'ms';
  byId('sample').lang = language.value;
  byId('sample').textContent = malay ? '“Buku itu di atas meja.” / “Bola itu di bawah meja.”' : '“The pen is above the book.”';
  caption.textContent = 'Waiting for speech.';
  clearCaptionSigns();
};
function motion(action, extra = {}) {
  avatar.contentWindow.postMessage({ target: 'companion.avatar', action, ...extra }, location.origin);
}
function resetSigns() {
  playing = false;
  serial++;
  queue = [];
  keyword.textContent = 'Waiting';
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
let sentenceRequest;
function clearCaptionSigns() {
  sentenceRequest?.abort();
  sentenceRequest = null;
  signCaption.hidden = true;
  resetSigns();
  played = [];
}
function showCaption(text, segment, final) {
  if (segment !== shownSegment || caption.textContent !== text) {
    clearCaptionSigns();
    shownSegment = segment;
  }
  const terms = sentenceTerms(text);
  signCaption.hidden = !final || terms.length < 2;
  if (terms.length > 1) {
    caption.textContent = text;
    state.textContent = final ? 'Caption ready to sign.' : 'Listening and updating captions…';
    return;
  }
  caption.replaceChildren();
  const matches = [];
  let end = 0;
  for (const term of terms) {
    const result = resolveBimQuery({ index, catalog: bimSenses, term: term.text, language: language.value });
    if (!result.motion) continue;
    const item = clips.get(result.motion.id);
    if (!item) continue;
    caption.append(text.slice(end, term.start));
    const mark = document.createElement('mark');
    mark.textContent = term.text;
    caption.append(mark);
    matches.push(item);
    end = term.end;
  }
  caption.append(text.slice(end));
  const changed = played.some((item, i) => matches[i] !== item);
  if (changed) { resetSigns(); played = []; }
  const startNow = !playing;
  queue.push(...matches.slice(played.length));
  played = matches;
  if (startNow) nextSign();
  state.textContent = final ? 'Caption finalized. Still listening.' : 'Listening and updating captions…';
}
signCaption.onclick = async () => {
  sentenceRequest?.abort();
  const request = sentenceRequest = new AbortController();
  const original = caption.textContent;
  resetSigns();
  state.textContent = 'Analyzing the caption with local AI…';
  try {
    const plan = await requestBimSentence(original, request.signal);
    if (request.signal.aborted) return;
    if (plan.status !== 'ready') { state.textContent = sentenceProblem(plan); return; }
    keyword.textContent = plan.order.join(' → ');
    state.textContent = 'Experimental sequence · Pending BIM user review';
    playing = true;
    motion('load', { clip: plan.clip, serial: ++serial });
  } catch {
    if (!request.signal.aborted) state.textContent = 'Couldn’t prepare the caption. Try again.';
  }
};
const avatarReady = new Promise((resolve, reject) => {
  addEventListener('message', event => {
    if (event.source !== avatar.contentWindow || event.origin !== location.origin || event.data?.type !== 'companion.avatar') return;
    if (event.data.ready) resolve();
    if (event.data.error) { state.textContent = 'Couldn’t play the BIM motion.'; reject(Error(state.textContent)); }
    if (event.data.ended === serial) nextSign();
  });
});
avatar.src = '/avatar/bim.html';
async function json(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) throw Error('Couldn’t load the classroom motion library. Refresh to try again.');
  return response.json();
}
async function prepare() {
  const { entries } = await json('/classroom-assets/index.json');
  await Promise.all(entries.map(async item => {
    const clip = await json('/classroom-assets/clips/' + item.sha256 + '.json');
    clips.set(item.id, { label: item.label, clip });
    index.ids.set(item.id, item);
    for (const alias of item.aliases) index.aliases.set(alias, item);
  }));
}
Promise.all([avatarReady, prepare()]).then(() => {
  ready = true;
  updateButton();
  state.textContent = window.SpeechSDK ? 'Try the sample or add Azure Speech settings for live captions.' : 'The sample is ready. Azure Speech didn’t load.';
}).catch(error => { state.textContent = error.message; });
const region = byId('azure-region'), key = byId('azure-key'), f0 = byId('azure-f0');
let active;
function updateButton() {
  trySample.disabled = !ready || Boolean(active);
  talk.disabled = !ready || !window.SpeechSDK || !f0.checked || !key.value.trim() || !/^[a-z0-9]+$/.test(region.value.trim());
}
trySample.onclick = () => {
  const text = language.value === 'ms' ? 'Pen itu di bawah buku.' : 'The pen is above the book.';
  shownSegment = -1;
  showCaption(text, 0, true);
  state.textContent = 'Playing a sample caption. The microphone is off.';
};
for (const input of [region, key, f0]) input.addEventListener('input', updateButton);
function finish(session, message) {
  if (active !== session) return;
  active = null;
  session.recognizer.close();
  session.audio.close();
  language.disabled = false;
  byId('azure-settings').disabled = false;
  clearCaptionSigns();
  talk.textContent = 'Start listening';
  talk.setAttribute('aria-pressed', 'false');
  state.textContent = message;
  updateButton();
}
talk.onclick = () => {
  if (active) {
    const session = active;
    talk.disabled = true;
    session.recognizer.stopContinuousRecognitionAsync(() => finish(session, 'Listening stopped.'), () => finish(session, 'The connection closed.'));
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
    trySample.disabled = true;
    language.disabled = byId('azure-settings').disabled = true;
    clearCaptionSigns();
    shownSegment = -1;
    let segment = 0;
    talk.disabled = true;
    state.textContent = 'Connecting to Azure Speech and the microphone…';
    caption.textContent = 'Waiting for speech.';
    recognizer.recognizing = (_, e) => {
      if (active === session && e.result.text) showCaption(e.result.text, segment, false);
    };
    recognizer.recognized = (_, e) => {
      if (active !== session) return;
      if (e.result.reason === sdk.ResultReason.RecognizedSpeech && e.result.text) showCaption(e.result.text, segment, true);
      else { clearCaptionSigns(); caption.textContent = 'Couldn’t recognize that. Try speaking again.'; }
      segment++;
    };
    recognizer.canceled = (_, e) => finish(session, e.reason === sdk.CancellationReason.Error ? 'Azure Speech stopped. Check the key, region, connection and quota.' : 'Listening stopped.');
    recognizer.sessionStopped = () => finish(session, 'Listening stopped.');
    recognizer.startContinuousRecognitionAsync(() => {
      if (active !== session) return;
      talk.disabled = false;
      talk.textContent = 'Stop listening';
      talk.setAttribute('aria-pressed', 'true');
      state.textContent = 'Listening with Azure Speech.';
    }, () => finish(session, 'Couldn’t start listening. Check microphone access and your Azure settings.'));
  } catch (error) {
    const message = error?.name === 'NotAllowedError' ? 'Microphone access was denied.' : 'Couldn’t start Azure Speech.';
    if (active) finish(active, message);
    else { audio?.close(); state.textContent = message; }
  }
};
addEventListener('pagehide', () => { if (active) finish(active, 'Listening stopped.'); key.value = ''; });
