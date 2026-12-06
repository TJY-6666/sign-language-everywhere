import { captionChoices } from './bim-caption.js';
import { connectBimPlayer } from './bim-player.js';
import { requestBimSentence } from './bim-sentence.js';
import { findBimEntry, sentenceTerms } from './bim-terms.js';

const panelStyle = `
  :host { position: fixed; inset: auto 20px 24px auto; z-index: 2147483646;
    width: min(344px, calc(100vw - 24px)); color: #fafaf9; font: 16px/1.5 system-ui, sans-serif; }
  section { position: relative; background: #171919; border-radius: 12px; overflow: hidden; }
  iframe { display: block; width: 100%; height: min(286px, 48dvh); border: 0; background: #303636; }
  button { color: #fff; background: #252828; border: 0; border-radius: 6px;
    min-height: 36px; padding: 0 10px; font: 13px system-ui, sans-serif; cursor: pointer; }
  button:hover { background: #373d3a; }
  button:focus-visible { outline: 2px solid white; outline-offset: 2px; }
  #close { position: absolute; top: 10px; right: 10px; }
  #caption { margin: 0; padding: 12px 14px; min-height: 24px; max-height: 23dvh; overflow: auto;
    white-space: pre-wrap; overflow-wrap: anywhere; }
  #feedback { margin: 0; padding: 0 14px 10px; color: #c3cbc6; font-size: 12px; }
  mark { background: #204d36; color: #c8ffd5; border-radius: 3px; box-decoration-break: clone; padding: .06em .14em; }
  .newest { text-decoration-line: underline; text-decoration-style: dashed; text-underline-offset: .24em; }
  [hidden] { display: none !important; }
  @media (max-width: 560px) {
    :host { inset: auto 12px 16px auto; width: min(290px, calc(100vw - 24px)); }
    iframe { height: min(224px, 43dvh); }
    #caption { padding: 9px 12px; }
  }
`;

function newestWordStart(previous, text) {
  const previousWords = previous.split(/\s+/u);
  const words = [...text.matchAll(/\S+/gu)];
  const changed = words.findIndex(([word], index) => word !== previousWords[index]);
  return (changed > 0 ? words[changed] : words.at(-1))?.index ?? text.length;
}

export function mountBimLiveCaption({ id, source, readCaption, loadIndex, loadMotion, onClose = () => {} }) {
  const host = document.createElement('aside');
  host.id = id;
  const root = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = panelStyle;
  const panel = document.createElement('section');
  panel.setAttribute('aria-label', `${source} BIM signing`);
  const avatar = document.createElement('iframe');
  avatar.title = '3D BIM signing avatar';
  const close = document.createElement('button');
  close.id = 'close'; close.type = 'button'; close.textContent = 'Close';
  close.setAttribute('aria-label', 'Close BIM signing');
  const caption = document.createElement('p');
  caption.id = 'caption';
  caption.setAttribute('aria-label', `${source} caption`);
  const feedback = document.createElement('p');
  feedback.id = 'feedback'; feedback.setAttribute('role', 'status');
  panel.append(avatar, close, caption, feedback);
  root.append(style, panel);
  document.body.append(host);

  let epoch = new AbortController();
  let visibleText = '', newest = 0, observedKey = null, observedAt = 0, submitted = false;
  let queue = [], ready = [], processing = false, active, lastPlayed, serial = 0;
  let catalog;

  function render() {
    const output = active ?? (lastPlayed?.text === visibleText ? lastPlayed : null);
    const text = output?.text ?? visibleText;
    const signed = output?.signed;
    const at = signed ? text.indexOf(signed) : -1;
    if (!text) {
      caption.textContent = `Waiting for ${source} captions.`;
      return;
    }
    const start = active && active.text !== visibleText ? active.newest : newest;
    function appendRange(parent, from, to) {
      const split = Math.min(to, Math.max(from, start));
      parent.append(text.slice(from, split));
      if (split === to) return;
      const underline = document.createElement('span');
      underline.className = 'newest';
      underline.textContent = text.slice(split, to);
      parent.append(underline);
    }
    caption.replaceChildren();
    if (at < 0) { appendRange(caption, 0, text.length); return; }
    const mark = document.createElement('mark');
    mark.title = 'BIM motion available';
    appendRange(caption, 0, at);
    appendRange(mark, at, at + signed.length);
    caption.append(mark);
    appendRange(caption, at + signed.length, text.length);
  }

  function message(text) {
    if (feedback.textContent !== text) feedback.textContent = text;
    feedback.hidden = !text;
  }

  const player = connectBimPlayer(avatar, event => {
    if (!active || (event.ended !== active.serial && !(event.error && event.serial === active.serial))) return;
    lastPlayed = event.error ? null : active;
    active = null;
    if (event.error) message('Couldn’t play this BIM motion.');
    else if (lastPlayed.text !== visibleText) message(processing ? 'Preparing BIM…' : '');
    if (!ready.length) render();
    playNext();
    void prepareNext();
  }, chrome.runtime.getURL('avatar/bim.html?view=caption'));
  const avatarReady = player.prepare();
  void avatarReady.catch(() => message('Couldn’t open the 3D avatar.'));

  function playNext() {
    if (active || !ready.length) return;
    active = { ...ready.shift(), serial: ++serial };
    render();
    message('Pending BIM user review');
    player.post('load', { clip: active.clip, serial: active.serial });
  }

  async function plan(text, signal) {
    if (globalThis.CompanionBimOffline) return requestBimSentence(text, signal, { caption: true });
    const terms = sentenceTerms(text);
    if (!terms.length) return { status: 'unsupported' };
    if (terms.length > 1) return requestBimSentence(text, signal, { caption: true });
    catalog ??= loadIndex().catch(error => { catalog = null; throw error; });
    const [term] = captionChoices(await catalog, text);
    const motion = term.result.motion ?? (term.result.reason === 'missing-sense' && findBimEntry(await catalog, term.text));
    if (motion) {
      const clip = await loadMotion(motion, signal);
      return { status: 'ready', clip, signedText: term.text };
    }
    return requestBimSentence(term.text, signal, { word: true });
  }

  async function prepareNext() {
    if (processing || !queue.length || ready.length >= 2) return;
    const { signal } = epoch;
    const cue = queue.shift();
    const { text } = cue;
    processing = true;
    if (!active) message('Preparing BIM…');
    try {
      const [result] = await Promise.all([plan(text, signal), avatarReady]);
      if (signal.aborted) return;
      if (result.status === 'ready' && result.clip) {
        ready.push({ ...cue, signed: result.signedText ?? text, clip: result.clip });
        playNext();
      } else if (!active && text === visibleText) {
        message('No BIM sequence available.');
      }
    } catch {
      if (!signal.aborted && !active) message('Couldn’t prepare BIM signing.');
    } finally {
      if (!signal.aborted) {
        processing = false;
        void prepareNext();
      }
    }
  }

  function submit() {
    if (submitted || !visibleText) return;
    submitted = true;
    if (visibleText.length > 300) {
      if (!active) message('No BIM sequence available.');
      return;
    }
    if (queue.length >= 4) queue.shift();
    queue.push({ text: visibleText, newest });
    void prepareNext();
  }

  function reset() {
    epoch.abort(); epoch = new AbortController();
    processing = submitted = false;
    active = lastPlayed = null;
    visibleText = ''; observedKey = null;
    queue = []; ready = [];
    player.post('reset');
    message(''); render();
  }

  function scan() {
    const cue = readCaption();
    if (!cue) {
      if (observedKey !== null || active || processing) reset();
      return;
    }
    const now = performance.now();
    const text = cue.text.trim();
    const key = cue.key ?? text;
    if (key !== observedKey && text !== visibleText) {
      // A prefix replacement is often the same sentence growing word by word.
      if (visibleText && !text.startsWith(visibleText) && !visibleText.startsWith(text)) submit();
      newest = newestWordStart(visibleText, text);
      visibleText = text; observedAt = now; submitted = false;
      if (!active) {
        if (!processing) message('');
        render();
      }
    }
    observedKey = key;
    const settle = /[.!?]$/u.test(text) ? 350 : 1050;
    if (cue.final || now - observedAt >= settle) submit();
  }

  const timer = setInterval(scan, 140);
  render(); scan();
  close.onclick = () => {
    clearInterval(timer);
    epoch.abort();
    player.dispose();
    host.remove();
    onClose();
  };
  return { reset, scan };
}
