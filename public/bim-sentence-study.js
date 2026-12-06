import { connectBimPlayer } from './bim-player.js';

const el = id => document.getElementById(id);
const input = el('trial'), retellForm = el('retell-form'), play = el('action'), status = el('status');
let trial, serial = 0;
const player = connectBimPlayer(el('avatar'), event => {
  if (event.ended === serial) {
    status.textContent = 'Playback complete.';
    play.textContent = 'Replay trial';
    play.disabled = false;
    retellForm.hidden = false;
  }
  if (event.serial === serial && event.error) {
    status.textContent = 'Couldn’t play this trial. Ask the facilitator for a replacement file.';
    play.disabled = false;
  }
});

input.addEventListener('change', async () => {
  const request = ++serial;
  trial = null;
  retellForm.reset();
  retellForm.hidden = play.hidden = true;
  player.post('reset');
  try {
    const file = input.files[0];
    if (!file || file.size > 4 * 1024 * 1024) throw Error('Invalid file');
    const data = JSON.parse(await file.text());
    if (data.version !== 1 || !/^[a-f0-9-]{36}$/.test(data.trialId ?? '') || data.clip?.format !== 'landmarks-v1') throw Error('Invalid trial');
    if (request !== serial) return;
    trial = data;
    play.textContent = 'Play trial';
    play.hidden = play.disabled = false;
    status.textContent = 'Trial ready.';
  } catch {
    if (request === serial) status.textContent = 'Choose a valid observer trial file.';
  }
});

play.addEventListener('click', async () => {
  if (!trial) return;
  const request = ++serial;
  play.disabled = true;
  status.textContent = 'Loading the trial…';
  try {
    await player.prepare();
    if (request === serial) {
      status.textContent = 'Playing the trial…';
      player.post('load', { clip: trial.clip, serial: request });
    }
  } catch {
    if (request === serial) {
      status.textContent = 'Couldn’t start the 3D avatar. Try again.';
      play.disabled = false;
    }
  }
});

retellForm.addEventListener('submit', event => {
  event.preventDefault();
  if (!trial || retellForm.hidden) return;
  const observerId = el('observer').value.trim(), retelling = el('retelling').value.trim();
  if (!observerId || !retelling) { status.textContent = 'Enter your observer ID and response.'; return; }
  const response = { trialId: trial.trialId, observerId, language: el('retell-language').value, retelling };
  const url = URL.createObjectURL(new Blob([JSON.stringify(response, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `bim-study-response-${trial.trialId}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
  status.textContent = 'Response download requested.';
});
