import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import '../extension/bim-library.js';
import { validateLandmarks } from '../extension/avatar/landmarks.js';
import { bimOrigin, bimSenses, bimTermKey, motionForSense, senseVersion } from '../public/bim-terms.js';

export class BimReviewError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const digest = text => createHash('sha256').update(text).digest('hex');
const binding = ({ senseVersion, id, sha256 }) => JSON.stringify([senseVersion, id, sha256]);
const paths = directory => ({ roster: path.join(directory, 'reviewers'), history: path.join(directory, 'history.json') });

async function readOrEmpty(read) {
  try { return await read(); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
}

function readJson(file) {
  return readFile(file, 'utf8').then(JSON.parse);
}

async function saveFile(file, contents) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, contents, { flag: 'wx', mode: 0o600 });
    await rename(temporary, file);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

async function readRoster(roster, testMode) {
  const files = await readOrEmpty(() => readdir(roster));
  const entries = await Promise.all(files.filter(file => /^[a-f0-9-]{36}\.json$/.test(file))
    .map(file => readJson(path.join(roster, file))));
  return entries.filter(entry => entry?.test === testMode && entry.id && entry.name && entry.verification && /^[a-f0-9]{64}$/.test(entry.codeHash));
}

export async function enrollBimReviewer(directory, name, verification, { testMode = false } = {}) {
  if (!name?.trim() || name.trim().length > 100 || !verification?.trim() || verification.trim().length > 500) {
    throw new Error('Enter the reviewer’s name and how you verified they use BIM.');
  }
  const { roster } = paths(directory);
  const code = randomBytes(32).toString('base64url');
  const entry = { id: randomUUID(), name: name.trim(), verification: verification.trim(), codeHash: digest(code), test: testMode };
  await mkdir(roster, { recursive: true });
  await writeFile(path.join(roster, `${entry.id}.json`), JSON.stringify(entry, null, 2), { flag: 'wx', mode: 0o600 });
  return code;
}

async function loadCloudIndex() {
  globalThis.CompanionBimOrigin = bimOrigin;
  return globalThis.CompanionBimLibrary.index(true);
}

async function loadCloudClip(hash) {
  const response = await fetch(`${bimOrigin}/clips/${hash}.json`, { signal: AbortSignal.timeout(12000), redirect: 'error' });
  if (!response.ok) throw new BimReviewError(502, 'Couldn’t download this motion for release.');
  return Buffer.from(await response.arrayBuffer());
}

function activeRecords(events) {
  const catalog = new Map(bimSenses.map(sense => [sense.senseId, sense]));
  const reports = [];
  const reviews = [];
  for (const event of events) {
    if (event.kind === 'sense') catalog.set(event.sense.senseId, event.sense);
    else if (event.kind === 'report') reports.push(event);
    else reviews.push(event);
  }
  const latest = new Map(reviews.map(event => [binding(event), event]));
  const released = new Map();
  const decisions = [];
  for (const event of reviews) {
    const sense = catalog.get(event.senseId);
    if (!sense || senseVersion(sense) !== event.senseVersion || latest.get(binding(event)) !== event) continue;
    const { state, senseId, id, sha256, label, reviewerId, meaningConfirmed, motionConfirmed, attribution, at } = event;
    const decision = { state, senseId, senseVersion: event.senseVersion, id, sha256 };
    if (state === 'returned') decisions.push(decision);
    if (state === 'approved' && reviewerId && meaningConfirmed && motionConfirmed && hasAttribution(attribution)) {
      decisions.push(decision);
      released.set(senseId, { ...decision, label, attribution, approvedAt: at });
    }
  }
  return { catalog: [...catalog.values()], reports, reviews, released, decisions };
}

function hasAttribution(attribution) {
  return attribution?.credit && attribution.license && URL.parse(attribution.source ?? '')?.protocol === 'https:'
    && URL.parse(attribution.license_url ?? '')?.protocol === 'https:';
}

const termPattern = /^[\p{L}\p{M}\p{N}]+(?:[-‐‑'’ ][\p{L}\p{M}\p{N}]+)*$/u;
function cleanTerm(raw) {
  if (typeof raw !== 'string' || raw.length > 160) throw new BimReviewError(400, 'Enter a single term or a short phrase.');
  const term = bimTermKey(raw);
  if (term.length > 80 || !termPattern.test(term) || term.split(' ').length > 6) throw new BimReviewError(400, 'Enter a single term or a short phrase.');
  return term;
}

function cleanSense(input, senseId, index) {
  const term = cleanTerm(input?.term);
  const { language, motionId } = input;
  const meaning = typeof input.meaning === 'string' ? input.meaning.trim() : '';
  const example = typeof input.example === 'string' ? input.example.trim() : '';
  if (!['en', 'ms'].includes(language)) throw new BimReviewError(400, 'Choose English or Malay.');
  if (!meaning || meaning.length > 280 || example.length > 280) throw new BimReviewError(400, 'Enter a meaning and keep each field to 280 characters.');
  if (motionId !== null && !index.ids.has(motionId)) throw new BimReviewError(400, 'Choose a motion from the cloud index.');
  return { senseId, term, language, meaning, example, motionId };
}

export function createBimReview({ directory, loadIndex = loadCloudIndex, loadClip = loadCloudClip, testMode = false }) {
  const { roster, history } = paths(directory);
  const readHistory = () => readOrEmpty(() => readJson(history));
  const readState = async () => activeRecords((await readHistory()).filter(event => event.test === testMode));
  const clipPath = hash => path.join(directory, 'approved-clips', `${hash}.json`);
  let writes = Promise.resolve();

  function entriesFor(index, { catalog, reviews, released }) {
    return catalog.map(sense => {
      const motion = motionForSense(index, sense);
      const { id = null, sha256 = null, label, attribution } = motion ?? {};
      const entry = { ...sense, senseVersion: senseVersion(sense), id, sha256, label, attribution };
      const matching = reviews.filter(event => binding(event) === binding(entry));
      return { ...entry, state: matching.at(-1)?.state ?? 'pending', revision: matching.length, history: matching, released: released.get(sense.senseId) };
    });
  }

  async function queue() {
    const [index, records, reviewers] = await Promise.all([loadIndex(), readState(), readRoster(roster, testMode)]);
    const motions = [...index.ids.values()].map(({ id, label }) => ({ id, label: label ?? id }));
    return { entries: entriesFor(index, records), reports: records.reports, motions, reviewerReady: reviewers.length > 0, testMode };
  }

  async function lookupData() {
    const { catalog, released, decisions } = await readState();
    return { catalog, released: testMode ? [] : [...released.values()], decisions: testMode ? [] : decisions };
  }

  async function published() {
    const { catalog, released } = await lookupData();
    return { version: 1, language: 'BIM', entries: released.map(entry => ({
      ...entry,
      sense: catalog.find(sense => sense.senseId === entry.senseId),
      motionUrl: `/api/bim/published/${entry.sha256}.json`,
    })) };
  }

  function checkClip(bytes, hash) {
    if (bytes.length > 2 * 1024 * 1024 || digest(bytes) !== hash) throw new BimReviewError(502, 'The motion does not match its recorded version.');
    try { validateLandmarks(JSON.parse(bytes.toString('utf8'))); }
    catch { throw new BimReviewError(502, 'The motion file could not be read.'); }
  }

  async function archiveClip(hash) {
    const file = clipPath(hash);
    try { checkClip(await readFile(file), hash); return; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const bytes = await loadClip(hash);
    checkClip(bytes, hash);
    await mkdir(path.dirname(file), { recursive: true });
    await saveFile(file, bytes);
  }

  async function save(event) {
    const events = await readHistory();
    await mkdir(directory, { recursive: true });
    await saveFile(history, JSON.stringify([...events, event], null, 2));
  }

  async function update(input, authorization) {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization ?? '')?.[1];
    const reviewers = await readRoster(roster, testMode);
    const reviewer = token && reviewers.find(entry => entry.codeHash === digest(token));
    if (!reviewer) throw new BimReviewError(401, 'Enter a valid reviewer access code.');

    const { senseId, senseVersion, id, sha256, revision, decision, meaningConfirmed, motionConfirmed } = input ?? {};
    const note = typeof input?.note === 'string' ? input.note.trim() : '';
    if (!['approve', 'return', 'resubmit', 'edit-sense', 'add-sense'].includes(decision)) throw new BimReviewError(400, 'Choose a review decision.');
    if (note.length > 1000) throw new BimReviewError(400, 'Keep the review note to 1,000 characters.');
    if (decision === 'approve' && (meaningConfirmed !== true || motionConfirmed !== true)) {
      throw new BimReviewError(400, 'Confirm the meaning and avatar motion before approving.');
    }
    if (decision === 'return' && !note) throw new BimReviewError(400, 'Add a reason before returning this sign.');

    const [index, records] = await Promise.all([loadIndex(), readState()]);
    const current = entriesFor(index, records).find(entry => entry.senseId === senseId);
    if (decision !== 'add-sense' && (!current || current.senseVersion !== senseVersion || current.id !== id || current.sha256 !== sha256 || current.revision !== revision)) {
      throw new BimReviewError(409, 'This review changed. Refresh the queue and check the current version.');
    }
    const author = { reviewerId: reviewer.id, reviewer: reviewer.name, at: new Date().toISOString(), test: testMode };

    if (decision === 'edit-sense' || decision === 'add-sense') {
      const nextSense = cleanSense(input.draft, decision === 'edit-sense' ? senseId : randomUUID(), index);
      if (records.catalog.some(sense => sense.senseId !== nextSense.senseId && sense.language === nextSense.language
        && sense.term === nextSense.term && bimTermKey(sense.meaning) === bimTermKey(nextSense.meaning))) {
        throw new BimReviewError(409, 'A sense with this meaning already exists for the term.');
      }
      await save({ kind: 'sense', sense: nextSense, ...author });
      const changed = await readState();
      return entriesFor(index, changed).find(entry => entry.senseId === nextSense.senseId);
    }
    if (!current.sha256) throw new BimReviewError(400, 'Choose a motion before recording a decision.');
    const allowed = { pending: ['approve', 'return'], approved: ['return'], returned: ['resubmit'] };
    if (!allowed[current.state].includes(decision)) throw new BimReviewError(409, 'This decision is no longer available.');

    const state = { approve: 'approved', return: 'returned', resubmit: 'pending' }[decision];
    if (decision === 'approve') {
      if (!hasAttribution(current.attribution)) throw new BimReviewError(400, 'Add source and licence links and a credit before approving.');
      await archiveClip(sha256);
    }
    const event = { senseId, senseVersion, id, sha256, state, note, label: current.label, attribution: current.attribution,
      meaningConfirmed: decision === 'approve', motionConfirmed: decision === 'approve', ...author };
    await save(event);
    return entriesFor(index, await readState()).find(entry => entry.senseId === senseId);
  }

  async function report(input) {
    const term = cleanTerm(input?.term);
    const { language, reason } = input;
    const { catalog, reports } = await readState();
    const senseId = input.senseId ?? null;
    if (!['en', 'ms'].includes(language) || !['missing-sense', 'missing-motion', 'ambiguous'].includes(reason)) {
      throw new BimReviewError(400, 'Choose a language and a reason.');
    }
    if (senseId !== null && !catalog.some(sense => sense.senseId === senseId && sense.term === term && sense.language === language)) {
      throw new BimReviewError(400, 'Choose a sense that matches the term and language.');
    }
    const duplicate = reports.some(item => item.language === language && item.reason === reason && (senseId ? item.senseId === senseId : item.senseId === null && item.term === term));
    if (!duplicate) await save({ kind: 'report', term, language, reason, senseId, at: new Date().toISOString(), test: testMode });
    return { recorded: true };
  }

  function serialize(operation) {
    const next = writes.then(operation);
    writes = next.catch(() => {});
    return next;
  }

  return {
    queue,
    lookupData,
    published,
    async status() { return (await lookupData()).decisions; },
    async publishedMotion(hash) {
      const { released } = await lookupData();
      if (!released.some(entry => entry.sha256 === hash)) throw new BimReviewError(404, 'This motion is not released.');
      const bytes = await readFile(clipPath(hash));
      checkClip(bytes, hash);
      return bytes;
    },
    decide: (input, authorization) => serialize(() => update(input, authorization)),
    report: input => serialize(() => report(input)),
  };
}
