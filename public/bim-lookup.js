import { bimOrigin, bimReviews, bimSenses, bimTermKey, findBimDecision, findBimSenses, resolveBimQuery, sentenceTerms } from './bim-terms.js';
import { connectBimPlayer } from './bim-player.js';

const browserOverlay = location.protocol === 'chrome-extension:' && document.documentElement.hasAttribute('data-reading-overlay');
const publishedPilot = document.documentElement.hasAttribute('data-published-pilot');
const hostedDemo = document.documentElement.hasAttribute('data-hosted-demo');
const browserPilot = browserOverlay && Boolean(globalThis.CompanionBimPilotOrigin);
if (!publishedPilot) {
  await import(browserOverlay ? './bim-library.js' : '/extension/bim-library.js');
  globalThis.CompanionBimOrigin ||= bimOrigin;
}
const library = globalThis.CompanionBimLibrary;
const sentenceTools = browserPilot || publishedPilot ? null : await import('./bim-sentence.js');

const byId = id => document.getElementById(id);
const input = byId('input'), sentence = byId('sentence'), empty = byId('empty');
const heading = byId('selected-term'), review = byId('review'), source = byId('source');
const status = byId('status'), action = byId('action');
const sentenceAction = byId('sign-sentence'), signOrder = byId('sign-order');
const sequenceSources = byId('sequence-sources');
const candidates = byId('candidates'), candidateList = byId('candidate-list');
const report = byId('report'), reportLanguage = byId('report-language'), reportStatus = byId('report-status');
const emptyIndex = { ids: new Map(), aliases: new Map() };
const sampleLookup = { catalog: bimSenses, released: [], decisions: [] };
let lookupData = sampleLookup;
let index, selection, request, serial = 0;
let reportPayload;
let choices = [];

function showStatus(message, { tone = '', button = '' } = {}) {
  status.textContent = message;
  status.dataset.tone = tone;
  action.textContent = button;
  action.hidden = !button;
}

function showFailure(message) {
  showStatus(message, { tone: 'notice', button: 'Try again' });
}

function highlightSign(position) {
  const match = request?.originalTerms?.[position];
  for (const { button } of choices) {
    if (button === match) button.setAttribute('aria-current', 'true');
    else button.removeAttribute('aria-current');
  }
  for (const [index, item] of [...signOrder.querySelectorAll('[data-gloss]')].entries()) {
    if (index === position) item.setAttribute('aria-current', 'step');
    else item.removeAttribute('aria-current');
  }
}

const player = connectBimPlayer(byId('avatar'), data => {
  if (!request) return;
  if (data.loaded === request.serial) showStatus(request.sentence ? 'Playing the sentence preview…' : 'Playing sign…');
  if (request.sentence && data.serial === request.serial && Number.isInteger(data.segment)) highlightSign(data.segment);
  if (data.ended === request.serial) {
    highlightSign(-1);
    showStatus('Playback complete.', { button: 'Replay' });
  }
  if (data.error && data.serial === request.serial) {
    highlightSign(-1);
    showFailure(request.sentence ? 'Couldn’t play the sentence preview.' : 'Couldn’t load this sign.');
  }
});

function markAvailable() {
  for (const { term, button } of choices) {
    button.toggleAttribute('data-available', findBimSenses(lookupData.catalog, term).some(sense =>
      Boolean(resolveBimQuery({ ...lookupData, index: index ?? emptyIndex, term, senseId: sense.senseId }).motion)));
  }
}

async function getIndex() {
  if (publishedPilot || browserPilot) return emptyIndex;
  index = await library.index();
  markAvailable();
  return index;
}

function stopLookup() {
  request?.controller.abort();
  highlightSign(-1);
  for (const { button } of choices) button.removeAttribute('data-in-sequence');
  request = null;
  signOrder.hidden = true;
  sequenceSources.hidden = true;
  sentenceAction.disabled = false;
  player.post('reset');
}

async function getLookupData(signal) {
  const localDemoOrigin = browserOverlay ? globalThis.CompanionBimSentenceOrigin : undefined;
  if (browserOverlay && !localDemoOrigin?.startsWith('http://127.0.0.1:')) return browserPilot ? library.pilot() : sampleLookup;
  const endpoint = localDemoOrigin ? `${localDemoOrigin}/lookup-data.json`
    : publishedPilot || hostedDemo ? '/lookup-data.json' : '/api/bim/lookup-data';
  const response = await fetch(endpoint, { signal });
  if (!publishedPilot && response.status === 404) return sampleLookup;
  if (!response.ok) throw Error('The BIM catalog is unavailable.');
  return response.json();
}

function setSourceLink(id, href, label) {
  const link = byId(id);
  const url = URL.parse(href ?? '');
  link.hidden = url?.protocol !== 'https:' || !label;
  if (!link.hidden) {
    link.href = url.href;
    link.textContent = label;
  }
}

function showEntry(term, entry, approvedMeaning) {
  if (entry.label && term.toLowerCase() !== entry.label.toLowerCase()) heading.textContent = `${term} · ${entry.label}`;
  review.textContent = approvedMeaning ? `Dictionary sense reviewed by a BIM user · ${approvedMeaning}`
    : 'Demo sign · Pending BIM user review';
  review.toggleAttribute('data-reviewed', Boolean(approvedMeaning));
  review.hidden = false;
  const attribution = entry.attribution;
  if (!attribution?.credit) return;
  byId('credit').textContent = attribution.credit;
  byId('changes').textContent = attribution.changes ?? '';
  setSourceLink('original', attribution.source, 'Original motion');
  setSourceLink('license', attribution.license_url, attribution.license);
  source.hidden = false;
}

function showCandidates(choice, result) {
  const restoreFocus = candidateList.contains(document.activeElement);
  candidates.hidden = result.candidates.length < 2;
  candidateList.replaceChildren(...result.candidates.map(sense => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = sense.meaning;
    button.setAttribute('aria-pressed', String(result.sense?.senseId === sense.senseId));
    button.addEventListener('click', () => lookUp(choice, false, sense.senseId));
    return button;
  }));
  if (restoreFocus) candidateList.querySelector('[aria-pressed="true"]')?.focus();
}

function showReport(term, { reason, sense }) {
  reportPayload = { term, reason, senseId: sense?.senseId };
  reportLanguage.value = sense?.language ?? '';
  reportLanguage.disabled = Boolean(sense);
  report.hidden = publishedPilot || hostedDemo || browserOverlay || lookupData === sampleLookup;
}

async function signSentence() {
  if (!sentenceTools || choices.length < 2) return;
  stopLookup();
  selection?.button.setAttribute('aria-pressed', 'false');
  selection = null;
  candidates.hidden = report.hidden = review.hidden = source.hidden = true;
  reportPayload = null;
  sentenceAction.disabled = true;
  heading.textContent = 'BIM sentence preview';
  showStatus(hostedDemo || globalThis.CompanionBimSentenceOrigin ? 'Analyzing the sentence…' : 'Analyzing the sentence with local AI…');
  const controller = new AbortController(), id = ++serial;
  request = { controller, serial: id, sentence: true };
  const { signal } = controller;
  try {
    const plan = await sentenceTools.requestBimSentence(input.value, signal);
    if (signal.aborted) return;
    if (plan.status !== 'ready') {
      showStatus(sentenceTools.sentenceProblem(plan), { tone: 'notice' });
      return;
    }
    request.originalTerms = (plan.sourceTerms ?? []).map(({ term, occurrence }) =>
      choices.filter(choice => bimTermKey(choice.term) === term)[occurrence]?.button);
    for (const button of request.originalTerms) button?.setAttribute('data-in-sequence', '');
    signOrder.replaceChildren('BIM signing order: ');
    plan.order.forEach((gloss, position) => {
      if (position) signOrder.append(' → ');
      const token = document.createElement('span');
      token.dataset.gloss = '';
      token.textContent = gloss;
      signOrder.append(token);
    });
    signOrder.hidden = false;
    review.textContent = 'Experimental sequence · Pending BIM user review';
    review.removeAttribute('data-reviewed');
    review.hidden = false;
    byId('sequence-credits').replaceChildren(...plan.sources.map(({ label, attribution }) => {
      const row = document.createElement('li');
      row.textContent = `${label}. ${attribution.credit}. ${attribution.changes} `;
      for (const [url, text] of [[attribution.source, 'Original motion'], [attribution.license_url, attribution.license]]) {
        if (URL.parse(url ?? '')?.protocol !== 'https:') continue;
        const link = document.createElement('a');
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener';
        link.textContent = text;
        row.classList.add('source-links');
        row.append(link);
      }
      return row;
    }));
    sequenceSources.hidden = false;
    showStatus('Loading sentence preview…');
    await player.prepare();
    if (!signal.aborted) player.post('load', { clip: plan.clip, serial: id });
  } catch {
    if (!signal.aborted) showFailure(browserOverlay && !globalThis.CompanionBimSentenceOrigin
      ? 'Couldn’t prepare the sentence. Check that the local BIM server is running.' : 'Couldn’t prepare the sentence preview. Try again.');
  } finally {
    if (!signal.aborted) sentenceAction.disabled = false;
  }
}

sentenceAction.addEventListener('click', () => {
  if (choices.length === 1) void lookUp(choices[0]);
  else void signSentence();
});

async function lookUp(choice, reload = false, senseId) {
  stopLookup();
  selection?.button.setAttribute('aria-pressed', 'false');
  selection = choice;
  choice.button.setAttribute('aria-pressed', 'true');
  heading.textContent = choice.term;
  review.hidden = true;
  source.hidden = true;
  report.hidden = true;
  reportStatus.textContent = '';
  reportPayload = null;
  if (!reload) source.open = false;
  showStatus('Looking up this term…');

  const controller = new AbortController();
  const { signal } = controller;
  const id = ++serial;
  request = { controller, serial: id, senseId };
  let entry;
  try {
    const [catalogData, value] = await Promise.all([
      getLookupData(signal), index ?? getIndex().catch(() => null),
    ]);
    if (signal.aborted) return;
    lookupData = catalogData;
    const result = resolveBimQuery({ ...catalogData, index: value ?? emptyIndex, term: choice.term, senseId });
    showCandidates(choice, result);
    const { release } = result;
    entry = result.motion;
    if (!entry) {
      if (result.reason === 'returned') {
        review.textContent = 'Returned for changes';
        review.removeAttribute('data-reviewed');
        review.hidden = false;
        showStatus('This sign is unavailable while changes are pending.', { tone: 'notice' });
        return;
      }
      if (!value && result.reason === 'missing-motion' && result.sense.motionId !== null) {
        showFailure('Couldn’t load the BIM sign library.');
        return;
      }
      if (sentenceTools && result.reason === 'missing-sense') {
        const added = await sentenceTools.requestBimSentence(choice.term, signal, { word: true }).catch(() => null);
        if (signal.aborted) return;
        if (added?.status === 'ready') {
          entry = added.entry;
          showEntry(choice.term, entry);
          showStatus('Loading sign…');
          await player.prepare();
          if (!signal.aborted) player.post('load', { clip: added.clip, serial: id });
          return;
        }
      }
      const message = result.reason === 'ambiguous' ? 'Choose a meaning before playing a sign.' : 'No BIM sign available for this term yet.';
      showStatus(message, { tone: result.reason === 'ambiguous' ? '' : 'notice' });
      showReport(choice.term, result);
      return;
    }
    const sampleDecision = catalogData === sampleLookup && findBimDecision(bimReviews, choice.term, entry);
    showEntry(choice.term, entry, release ? result.sense.meaning : sampleDecision?.meaning);
    showStatus('Loading sign…');
    let clipPromise;
    if (!release) clipPromise = library.clip(entry.id, { signal, reload, expectedSha256: entry.sha256 });
    else if (browserPilot) clipPromise = library.pilotClip(entry.id, entry.sha256, signal);
    else clipPromise = fetch(`/api/bim/published/${entry.sha256}.json`, { signal }).then(response => {
      if (!response.ok) throw Error('The published motion is unavailable.');
      return response.json();
    });
    const [clip] = await Promise.all([clipPromise, player.prepare()]);
    if (!signal.aborted) player.post('load', { clip, serial: id });
  } catch {
    if (!signal.aborted) showFailure(entry ? 'Couldn’t load this sign.' : 'Couldn’t load the BIM sign library.');
  }
}

function renderSentence() {
  stopLookup();
  selection = null;
  candidates.hidden = true;
  report.hidden = true;
  reportPayload = null;
  heading.textContent = 'BIM sign';
  review.hidden = true;
  source.hidden = true;
  const text = input.value;
  const terms = sentenceTerms(text, lookupData.catalog);
  sentenceAction.hidden = !sentenceTools || !terms.length;
  sentenceAction.textContent = terms.length === 1 ? 'Look up sign' : 'Sign sentence';
  showStatus(sentenceAction.hidden || terms.length === 1 ? 'Choose a term to see its sign.' : 'Select Sign sentence to play a sequence.');
  const content = document.createDocumentFragment();
  let end = 0;
  choices = terms.map(term => {
    content.append(text.slice(end, term.start));
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'term';
    button.textContent = term.text;
    button.setAttribute('aria-pressed', 'false');
    const choice = { term: term.text, button };
    button.addEventListener('click', () => lookUp(choice));
    content.append(button);
    end = term.end;
    return choice;
  });
  content.append(text.slice(end));
  sentence.replaceChildren(content);
  empty.hidden = terms.length > 0;
  empty.textContent = text.trim() ? 'Enter a sentence with words to look up.' : 'Enter a sentence to start.';
  markAvailable();
}

input.addEventListener('input', renderSentence);
if (!sentenceTools) byId('lookup-intro').textContent = 'Look up a word or phrase in Bahasa Isyarat Malaysia.';
input.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return;
  event.preventDefault();
  if (choices.length === 1) void lookUp(choices[0]);
  else if (!sentenceAction.disabled) void signSentence();
});
if (browserOverlay) {
  let initialized = false;
  input.value = '';
  addEventListener('message', event => {
    const text = event.data?.text;
    if (initialized || event.source !== parent || event.data?.type !== 'bim.reading-selection'
      || typeof text !== 'string' || !text.trim() || text.length > 4000) return;
    initialized = true;
    input.value = text;
    renderSentence();
  });
  addEventListener('keydown', event => {
    if (event.key === 'Escape') parent.postMessage({ type: 'bim.close-reading-lookup' }, '*');
  });
  parent.postMessage({ type: 'bim.reading-ready' }, '*');
}
report.addEventListener('submit', async event => {
  event.preventDefault();
  const current = reportPayload;
  if (!current) return;
  reportStatus.textContent = 'Sending this term…';
  try {
    const response = await fetch('/api/bim/report', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...current, language: reportLanguage.value }),
    });
    if (!response.ok) throw Error('The term could not be sent.');
    if (reportPayload === current) reportStatus.textContent = 'Term flagged for review.';
  } catch {
    if (reportPayload === current) reportStatus.textContent = 'Couldn’t flag this term. Try again.';
  }
});
action.addEventListener('click', () => {
  if (action.textContent === 'Try again') {
    if (request?.sentence) void signSentence();
    else if (selection) {
      selection.button.focus();
      void lookUp(selection, true, request?.senseId);
    }
  } else {
    showStatus(request?.sentence ? 'Playing the sentence preview…' : 'Playing sign…', { button: 'Replay' });
    player.post('replay');
  }
});
void player.prepare().catch(() => {});
void getIndex().catch(() => {});
void getLookupData().then(data => {
  if (!selection && !request) {
    lookupData = data;
    renderSentence();
  }
  const browse = byId('browse-library');
  if (browse) {
    const terms = [...new Set(data.catalog.filter(sense => sense.motionId !== null).map(sense => sense.term))]
      .sort((first, next) => first.localeCompare(next));
    const filter = byId('library-filter');
    function showTerms() {
      const matches = terms.filter(term => term.includes(bimTermKey(filter.value)));
      byId('library-results').textContent = matches.length > 24 ? `Showing 24 of ${matches.length} terms. Refine your search.`
        : `${matches.length} ${matches.length === 1 ? 'term' : 'terms'} found.`;
      byId('library-terms').replaceChildren(...matches.slice(0, 24).flatMap(term => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'term';
        button.textContent = term;
        button.onclick = () => {
          input.value = term;
          renderSentence();
          if (choices.length === 1) void lookUp(choices[0]);
          else choices[0]?.button.focus();
        };
        return [button, ' '];
      }));
    }
    filter.addEventListener('input', showTerms);
    showTerms();
  }
}).catch(() => {});
renderSentence();
