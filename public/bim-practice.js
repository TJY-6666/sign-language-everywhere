import '/extension/bim-library.js';
import { connectBimPlayer } from './bim-player.js';

globalThis.CompanionBimOrigin = location.origin + '/classroom-assets';
const play = document.querySelector('#play');
const choices = document.querySelector('#choices');
const prompt = document.querySelector('#prompt');
let serial = 0;
let clip;

function retry() {
  clip = null;
  play.disabled = false;
  choices.disabled = true;
  play.textContent = 'Try again';
  prompt.textContent = 'The sign could not play. Try loading it again.';
}

const player = connectBimPlayer(document.querySelector('#avatar'), event => {
  if (event.serial === serial && event.error) return retry();
  if (event.ended !== serial) return;
  choices.disabled = false;
  play.disabled = false;
  play.textContent = 'Replay';
  prompt.textContent = 'Choose the picture that matches.';
}, '/avatar/bim.html?view=caption&character=panda');

async function watch() {
  play.disabled = true;
  choices.disabled = true;
  for (const button of choices.querySelectorAll('button')) button.removeAttribute('data-picked');
  play.textContent = 'Loading…';
  prompt.textContent = 'Watch the guide’s hands.';
  try {
    const [motion] = await Promise.all([
      clip ?? globalThis.CompanionBimLibrary.clip('mysign-below'), player.prepare(),
    ]);
    if (!motion) throw Error('Missing practice motion');
    clip = motion;
    player.post('load', { clip, serial: ++serial });
    play.textContent = 'Playing…';
  } catch { retry(); }
}

play.addEventListener('click', watch);
choices.addEventListener('click', event => {
  const picked = event.target.closest('button');
  if (!picked || choices.disabled) return;
  for (const button of choices.querySelectorAll('button')) button.toggleAttribute('data-picked', button === picked);
  const correct = picked.dataset.answer === 'below';
  prompt.textContent = correct ? 'Yes! The ball is below the table.' : 'Try the sign again, then choose a picture.';
  if (correct) choices.disabled = true;
});
watch();
