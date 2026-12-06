import '/extension/bim-library.js';
import { bimOrigin } from './bim-terms.js';
import { connectBimPlayer } from './bim-player.js';

globalThis.CompanionBimOrigin = bimOrigin;
const library = globalThis.CompanionBimLibrary;
const el = id => document.getElementById(id);
const endpoint = '/api/bim/reviews';
const form = el('decision-form'), code = el('code'), note = el('note');
const confirmMeaning = el('confirm-meaning'), confirmMotion = el('confirm-motion');
const play = el('play'), playStatus = el('play-status'), refresh = el('refresh');
const queueStatus = el('queue-status'), feedback = el('decision-feedback');
const record = el('record'), queueList = el('queue-list');
const senseForm = el('sense-form'), senseEditor = el('sense-editor'), senseFeedback = el('sense-feedback');
const dateFormat = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' });
let entries = [], motions = [], current, reviewerReady = false, testMode = false, saving = false, stale = false;
let editorMode = 'edit-sense';
let serial = 0, motion, watched = false;

const player = connectBimPlayer(el('avatar'), data => {
  if (!motion) return;
  if (data.loaded === motion.serial) playStatus.textContent = 'Playing motion…';
  if (data.ended === motion.serial) {
    watched = true;
    playStatus.textContent = 'Playback complete.';
    play.textContent = 'Replay motion';
    play.disabled = false;
    confirmMotion.disabled = false;
  }
  if (data.serial === motion.serial && data.error) failPreview();
});

function stateLabel(state) {
  return { pending: 'Pending review', returned: 'Returned for changes', approved: testMode ? 'Approved (test only)' : 'Approved' }[state];
}

function displayTerm(entry) {
  return entry.language === 'en' ? entry.term[0].toUpperCase() + entry.term.slice(1) : entry.term;
}

function showFeedback(message, isError = false) {
  feedback.textContent = message;
  feedback.toggleAttribute('data-error', isError);
}

function updateControls() {
  el('decision-fields').disabled = !reviewerReady || saving || stale;
  el('sense-fields').disabled = !reviewerReady || saving || stale;
  el('new-sense').disabled = !reviewerReady || saving || stale;
  el('approve').hidden = !current.sha256 || current.state !== 'pending';
  el('approve').disabled = !watched || !confirmMeaning.checked || !confirmMotion.checked;
  el('approval-checks').hidden = !current.sha256 || current.state !== 'pending';
  el('return').hidden = !current.sha256 || current.state === 'returned';
  el('resubmit').hidden = current.state !== 'returned';
  el('note-hint').textContent = current.state === 'returned' ? 'Add a note if the sign is ready to review again.' : 'Include a reason when returning a sign.';
}

function renderQueue() {
  queueList.replaceChildren();
  for (const [language, title] of [['en', 'English'], ['ms', 'Malay']]) {
    const section = document.createElement('div');
    const heading = document.createElement('h3');
    heading.textContent = title;
    const list = document.createElement('ul');
    for (const entry of entries.filter(item => item.language === language)) {
      const row = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'queue-entry';
      button.dataset.sense = entry.senseId;
      button.setAttribute('aria-pressed', String(current?.senseId === entry.senseId));
      const term = document.createElement('strong');
      term.textContent = displayTerm(entry);
      term.lang = language;
      const state = document.createElement('span');
      state.textContent = entry.sha256 ? stateLabel(entry.state) : 'Needs motion';
      button.append(term, state);
      if (entries.some(other => other !== entry && other.language === language && other.term === entry.term)) {
        const meaning = document.createElement('small');
        meaning.textContent = entry.meaning;
        button.append(meaning);
      }
      button.addEventListener('click', () => {
        if (!saving && current !== entry) selectEntry(entry);
      });
      row.append(button);
      list.append(row);
    }
    if (list.children.length) {
      section.append(heading, list);
      queueList.append(section);
    }
  }
}

function renderReports(reports) {
  const reasons = { 'missing-sense': 'Missing sense', 'missing-motion': 'Missing motion', ambiguous: 'Unclear meaning' };
  el('no-reports').hidden = reports.length > 0;
  el('reports').replaceChildren(...reports.map(report => {
    const row = document.createElement('li');
    const sense = entries.find(entry => entry.senseId === report.senseId);
    const language = report.language === 'ms' ? 'Malay' : 'English';
    row.textContent = `${report.term} · ${language} · ${reasons[report.reason]}${sense ? ` · ${sense.meaning}` : ''}`;
    return row;
  }));
}

function setEditor(mode, item) {
  editorMode = mode;
  el('editor-title').textContent = mode === 'add-sense' ? 'Add a sense' : 'Edit this sense';
  el('draft-term').value = item?.term ?? '';
  el('draft-language').value = item?.language ?? 'en';
  el('draft-meaning').value = item?.meaning ?? '';
  el('draft-example').value = item?.example ?? '';
  el('draft-motion').replaceChildren(new Option('No motion assigned', ''), ...motions.map(motion => new Option(motion.label, motion.id)));
  el('draft-motion').value = item?.id ?? '';
  el('draft-code').value = '';
  senseFeedback.textContent = '';
}

function stopPreview() {
  motion?.controller.abort();
  motion = null;
  watched = false;
  confirmMotion.checked = false;
  confirmMotion.disabled = true;
  play.textContent = 'Play motion';
  play.disabled = false;
  playStatus.textContent = current?.sha256 ? 'Play the motion to review it.' : 'Choose a motion to preview this sense.';
  player.post('reset');
}

function sourceLink(id, href, label) {
  const link = el(id);
  const url = URL.parse(href ?? '');
  link.hidden = url?.protocol !== 'https:' || !label;
  if (!link.hidden) {
    link.href = url.href;
    link.textContent = label;
  }
}

function selectEntry(entry) {
  current = entry;
  for (const button of queueList.querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.sense === entry?.senseId));
  }
  if (!entry) {
    record.hidden = true;
    return;
  }
  record.hidden = false;
  form.reset();
  stopPreview();
  play.hidden = !entry.sha256;
  senseEditor.open = false;
  setEditor('edit-sense', entry);
  showFeedback('');
  el('term').textContent = displayTerm(entry);
  el('term').lang = entry.language;
  el('meaning').textContent = entry.meaning;
  el('example').textContent = entry.example;
  el('example').lang = entry.language;
  el('decision-state').textContent = entry.sha256 ? stateLabel(entry.state) : 'Needs motion';
  el('decision-state').dataset.state = testMode && entry.state === 'approved' ? 'test-approved' : entry.state;
  el('sense-id').textContent = entry.senseId;
  el('motion-version').textContent = entry.sha256 ?? 'No motion assigned';
  el('release-status').textContent = entry.released
    ? `${testMode ? 'Test release' : 'Reviewed release'} · ${entry.released.sha256.slice(0, 12)}${entry.released.sha256 !== entry.sha256 ? ' · Earlier motion version' : ''}`
    : 'No reviewed motion released yet.';
  el('credit').textContent = entry.attribution?.credit ?? '';
  el('changes').textContent = entry.attribution?.changes ?? '';
  sourceLink('original', entry.attribution?.source, 'Original motion');
  sourceLink('license', entry.attribution?.license_url, entry.attribution?.license);
  el('reviewer-status').textContent = reviewerReady ? 'Use your assigned code to sign off.' : 'No BIM reviewers enrolled. You can still preview signs.';
  el('no-history').hidden = entry.history.length > 0;
  el('history').replaceChildren(...entry.history.toReversed().map(event => {
    const row = document.createElement('li');
    const time = document.createElement('time');
    time.dateTime = event.at;
    time.textContent = dateFormat.format(new Date(event.at));
    row.append(`${stateLabel(event.state)} · ${event.reviewer} · `, time);
    if (event.note) row.append(` · ${event.note}`);
    return row;
  }));
  updateControls();
  void player.prepare().catch(() => {});
}

async function loadQueue() {
  refresh.disabled = true;
  queueStatus.textContent = 'Loading review queue…';
  try {
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(14000) });
    if (!response.ok) throw Error('Review queue unavailable.');
    const queue = await response.json();
    ({ entries, motions, reviewerReady, testMode } = queue);
    stale = false;
    el('test-mode').hidden = !testMode;
    queueStatus.textContent = entries.length ? '' : 'No signs are available for review.';
    renderQueue();
    renderReports(queue.reports);
    selectEntry(entries.find(entry => entry.senseId === current?.senseId) ?? entries[0]);
  } catch {
    stale = true;
    if (current) updateControls();
    queueStatus.textContent = 'Couldn’t load the review queue. Select Refresh to try again.';
  } finally {
    refresh.disabled = false;
  }
}

function failPreview() {
  stopPreview();
  playStatus.textContent = 'Couldn’t load this motion.';
  play.textContent = 'Try again';
  updateControls();
}

function requestDecision(payload, accessCode) {
  return fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + accessCode.trim() },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(30000),
  });
}

function reviewTarget({ senseId, senseVersion, id, sha256, revision }) {
  return { senseId, senseVersion, id, sha256, revision };
}

play.addEventListener('click', async () => {
  play.disabled = true;
  if (watched) {
    playStatus.textContent = 'Playing motion…';
    player.post('replay');
    return;
  }
  const entry = current;
  const controller = new AbortController();
  const { signal } = controller;
  const id = ++serial;
  motion = { controller, serial: id };
  playStatus.textContent = 'Loading motion…';
  try {
    const index = await library.index(true);
    signal.throwIfAborted();
    if (index.ids.get(entry.id)?.sha256 !== entry.sha256) {
      stale = true;
      failPreview();
      playStatus.textContent = 'The motion changed. Refresh the queue.';
      return;
    }
    const [clip] = await Promise.all([
      library.clip(entry.id, { signal, expectedSha256: entry.sha256 }), player.prepare(),
    ]);
    if (!signal.aborted) player.post('load', { clip, serial: id });
  } catch {
    if (!signal.aborted) failPreview();
  }
});

form.addEventListener('change', updateControls);
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (saving || stale || !reviewerReady) return;
  const decision = event.submitter?.value;
  if (decision === 'return' && !note.value.trim()) {
    showFeedback('Add a reason before returning this sign.', true);
    note.focus();
    return;
  }
  const { senseId } = current;
  const payload = { ...reviewTarget(current), decision, note: note.value,
    meaningConfirmed: confirmMeaning.checked, motionConfirmed: confirmMotion.checked && watched };
  saving = true;
  refresh.disabled = true;
  updateControls();
  showFeedback('Saving decision…');
  try {
    const response = await requestDecision(payload, code.value);
    const result = await response.json();
    if (!response.ok) {
      if (response.status === 409) stale = true;
      if (response.status === 401) code.value = '';
      showFeedback(result.error, true);
      return;
    }
    entries = entries.map(entry => entry.senseId === senseId ? result : entry);
    renderQueue();
    selectEntry(result);
    el('term').focus();
    showFeedback('Decision saved.');
  } catch {
    showFeedback('Couldn’t confirm the save. Refresh the queue before retrying.', true);
    stale = true;
  } finally {
    saving = false;
    refresh.disabled = false;
    updateControls();
  }
});

el('new-sense').addEventListener('click', () => {
  setEditor('add-sense');
  senseEditor.open = true;
  el('draft-term').focus();
});

senseForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (saving || stale || !reviewerReady) return;
  const draft = {
    term: el('draft-term').value, language: el('draft-language').value, meaning: el('draft-meaning').value,
    example: el('draft-example').value, motionId: el('draft-motion').value || null,
  };
  const payload = { ...(editorMode === 'edit-sense' ? reviewTarget(current) : {}), decision: editorMode, draft };
  saving = true;
  refresh.disabled = true;
  updateControls();
  senseFeedback.textContent = 'Saving sense…';
  try {
    const response = await requestDecision(payload, el('draft-code').value);
    const result = await response.json();
    if (!response.ok) {
      if (response.status === 409) stale = true;
      if (response.status === 401) el('draft-code').value = '';
      senseFeedback.textContent = result.error;
      return;
    }
    entries = entries.some(entry => entry.senseId === result.senseId)
      ? entries.map(entry => entry.senseId === result.senseId ? result : entry) : [...entries, result];
    renderQueue();
    selectEntry(result);
    el('term').focus();
    showFeedback('Sense saved.');
  } catch {
    stale = true;
    senseFeedback.textContent = 'Couldn’t confirm the save. Refresh the queue before retrying.';
  } finally {
    saving = false;
    refresh.disabled = false;
    updateControls();
  }
});

refresh.addEventListener('click', loadQueue);
void loadQueue();
