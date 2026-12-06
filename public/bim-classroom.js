import { connectBimPlayer } from './bim-player.js';
import { requestBimSentence, sentenceProblem } from './bim-sentence.js';

const byId = id => document.getElementById(id);
const talk = byId('talk'), status = byId('status'), language = byId('language');
let stream, speech, serial = 0, signing;
const player = connectBimPlayer(byId('avatar'), data => {
  if (data.ended === serial) status.textContent = 'Playback complete.';
  if (data.error && data.serial === serial) status.textContent = 'Couldn’t play the BIM motion.';
});
const avatarReady = player.prepare();
void avatarReady.catch(() => { status.textContent = 'Couldn’t start the 3D avatar.'; });

async function sign(text) {
  signing?.abort();
  const controller = signing = new AbortController();
  const id = ++serial;
  byId('caption').textContent = text;
  byId('order').textContent = '';
  player.post('reset');
  status.textContent = 'Preparing BIM signing…';
  try {
    const [plan] = await Promise.all([requestBimSentence(text, controller.signal, { caption: true }), avatarReady]);
    if (controller.signal.aborted) return;
    if (plan.status !== 'ready') { status.textContent = sentenceProblem(plan); return; }
    byId('order').textContent = plan.order.join(' → ');
    status.textContent = 'Playing BIM signs…';
    player.post('load', { clip: plan.clip, serial: id });
  } catch {
    if (!controller.signal.aborted) status.textContent = 'Couldn’t prepare BIM signing.';
  }
}

byId('sample').onclick = () => void sign(language.value === 'ms' ? 'Pensil di bawah kotak.' : 'The camera is above the door.');

function record() {
  const current = stream;
  if (!current) return;
  const recorder = new MediaRecorder(current);
  recorder.ondataavailable = async ({ data }) => {
    if (stream !== current || !data.size) return;
    speech ??= new AbortController();
    try {
      const result = await fetch(`/api/bim/speech?language=${language.value}`, { method: 'POST', body: data, signal: speech.signal });
      if (!result.ok) throw Error('Local speech failed.');
      const { text } = await result.json();
      if (stream === current && text?.trim()) void sign(text);
    } catch {
      if (stream === current) status.textContent = 'Couldn’t recognize this audio. Try again.';
    } finally {
      if (stream === current) record();
    }
  };
  recorder.start();
  setTimeout(() => { if (recorder.state === 'recording') recorder.stop(); }, 5000);
}

function stop() {
  stream?.getTracks().forEach(track => track.stop());
  stream = null;
  speech?.abort();
  speech = null;
  language.disabled = false;
  talk.textContent = 'Start listening';
  status.textContent = 'Listening stopped.';
}

talk.onclick = async () => {
  if (stream) { stop(); return; }
  talk.disabled = true;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    language.disabled = true;
    talk.textContent = 'Stop listening';
    status.textContent = 'Listening… Speak a short sentence.';
    record();
  } catch { status.textContent = 'Couldn’t access the microphone.'; }
  finally { talk.disabled = false; }
};

async function waitForSpeech() {
  try {
    const response = await fetch('/api/bim/speech');
    if ((await response.json()).ready) {
      talk.disabled = false;
      if (status.textContent === 'Loading local speech model…') status.textContent = 'Ready to listen.';
      return;
    }
  } catch { status.textContent = 'Local speech service disconnected.'; }
  setTimeout(waitForSpeech, 1500);
}
void waitForSpeech();
addEventListener('pagehide', stop);
