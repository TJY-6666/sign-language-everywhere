import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createBimReview, enrollBimReviewer } from '../server/bim-review.mjs';
import { stageBimPilot } from '../scripts/stage-bim-pilot.mjs';
import { findBimDecision } from '../public/bim-terms.js';

const clips = new Map();
function indexWithVersion(version) {
  const entries = ['above', 'below', 'one'].map(term => {
    const frame = { pose: Array.from({ length: 6 }, () => [0, 0, 0]), left: null, right: null };
    const bytes = Buffer.from(JSON.stringify({ format: 'landmarks-v1', fps: 20, frames: [frame, frame], term, version }));
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    clips.set(sha256, bytes);
    return { id: `mysign-${term}`, label: term, sha256, attribution: {
      credit: 'Fixture', license: 'Fixture licence', source: 'https://example.test/source', license_url: 'https://example.test/licence',
    } };
  });
  return {
    ids: new Map(entries.map(entry => [entry.id, entry])),
    aliases: new Map(entries.map(entry => [entry.id.slice(7), entry])),
  };
}
const loadClip = async sha256 => clips.get(sha256);

function request(entry, decision, options = {}) {
  return { senseId: entry.senseId, senseVersion: entry.senseVersion, id: entry.id, sha256: entry.sha256, revision: entry.revision,
    decision, meaningConfirmed: true, motionConfirmed: true, ...options };
}

async function newStore(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'bim-review-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('requires enrolled credentials and both attestations, and isolates test approvals', async t => {
  const directory = await newStore(t);
  const loadIndex = async () => indexWithVersion(1);
  const service = createBimReview({ directory, loadIndex, loadClip, testMode: true });
  const initial = await service.queue();
  assert.equal(initial.reviewerReady, false);
  assert.deepEqual(initial.entries.map(row => row.state), Array(8).fill('pending'));
  const [above] = initial.entries;
  await assert.rejects(service.decide(request(above, 'approve', { reviewer: 'Fake', verified: true })), { status: 401 });
  const auth = 'Bearer ' + await enrollBimReviewer(directory, 'Fixture reviewer', 'Fixture verification', { testMode: true });
  await assert.rejects(service.decide(request(above, 'approve', { motionConfirmed: false }), auth), { status: 400 });
  await assert.rejects(service.decide(request(above, 'return'), auth), { status: 400 });
  await assert.rejects(service.decide(request(above, 'approve', { senseVersion: 'Other meaning' }), auth), { status: 409 });
  await assert.rejects(service.decide(request(above, 'approve', { sha256: '0'.repeat(64) }), auth), { status: 409 });
  const approved = await service.decide(request(above, 'approve'), auth);
  assert.equal(approved.state, 'approved');
  assert.equal(approved.history[0].test, true);
  assert.equal(approved.history[0].reviewer, 'Fixture reviewer');
  assert.deepEqual(await service.status(), []);
  const production = createBimReview({ directory, loadIndex, loadClip });
  assert.equal((await production.queue()).entries[0].state, 'pending');
  assert.deepEqual(await production.status(), []);
  await assert.rejects(production.decide(request(above, 'approve'), auth), { status: 401 });
});

test('persists exact-version decisions, fences concurrent updates and supports return and resubmission', async t => {
  const directory = await newStore(t);
  const auth = 'Bearer ' + await enrollBimReviewer(directory, 'Isolated fixture', 'Unit-test identity');
  let version = 1;
  const loadIndex = async () => indexWithVersion(version);
  let service = createBimReview({ directory, loadIndex, loadClip });
  const [above, below, one] = (await service.queue()).entries;
  const [first, stale] = await Promise.allSettled([
    service.decide(request(above, 'approve'), auth),
    service.decide(request(above, 'return', { note: 'Concurrent decision' }), auth),
  ]);
  assert.equal(first.value.state, 'approved');
  assert.equal(stale.reason.status, 409);

  service = createBimReview({ directory, loadIndex, loadClip });
  assert.equal((await service.queue()).entries[0].state, 'approved');
  const status = await service.status();
  assert.equal(findBimDecision(status, 'above', above)?.state, 'approved');
  assert.equal(findBimDecision(status, 'di atas', above), undefined);
  assert.equal(findBimDecision(status, 'below', below), undefined);
  assert.equal(findBimDecision(status, 'one', one), undefined);
  assert.equal(first.value.history[0].meaningConfirmed, true);
  assert.equal(first.value.history[0].motionConfirmed, true);
  assert.ok(Number.isFinite(Date.parse(first.value.history[0].at)));

  version = 2;
  const changed = (await service.queue()).entries[0];
  assert.equal(changed.state, 'pending');
  assert.equal(findBimDecision(await service.status(), 'above', changed), undefined);
  await assert.rejects(service.decide(request(first.value, 'return', { note: 'Old bytes' }), auth), { status: 409 });
  version = 1;
  const returned = await service.decide(request(first.value, 'return', { note: 'Review the hand position again.' }), auth);
  assert.equal((await service.status()).find(entry => entry.senseId === above.senseId)?.state, 'returned');
  assert.equal(returned.history.at(-1).note, 'Review the hand position again.');
  const pending = await service.decide(request(returned, 'resubmit'), auth);
  assert.equal(pending.state, 'pending');
  assert.equal(pending.history.length, 3);
  assert.deepEqual(await service.status(), []);
});

test('keeps separate right senses and deduplicates flags without storing the reader’s sentence', async t => {
  const directory = await newStore(t);
  const auth = 'Bearer ' + await enrollBimReviewer(directory, 'Isolated fixture', 'Unit-test identity');
  const service = createBimReview({ directory, loadIndex: async () => indexWithVersion(1), loadClip });
  const right = (await service.queue()).entries.filter(entry => entry.term === 'right');
  assert.deepEqual(right.map(entry => entry.senseId), ['en-right-direction', 'en-right-correct']);
  await assert.rejects(service.decide(request(right[0], 'approve'), auth), { status: 400 });
  await Promise.all([
    service.report({ term: 'RIGHT', language: 'en', reason: 'ambiguous', sentence: 'Keep this original sentence private.' }),
    service.report({ term: 'right', language: 'en', reason: 'ambiguous' }),
    service.report({ term: 'right', language: 'ms', reason: 'missing-sense' }),
  ]);
  const edited = await service.decide(request(right[0], 'edit-sense', {
    draft: { term: 'right', language: 'en', meaning: 'Move toward the right-hand side.', example: right[0].example, motionId: null },
  }), auth);
  assert.equal(edited.senseId, right[0].senseId);
  assert.notEqual(edited.senseVersion, right[0].senseVersion);
  const state = await service.queue();
  assert.equal(state.reports.length, 2);
  assert.deepEqual(state.entries.find(item => item.senseId === right[1].senseId), right[1]);
  assert.ok(!(await readFile(path.join(directory, 'history.json'), 'utf8')).includes('Keep this original sentence private.'));
  assert.deepEqual((await service.published()).entries, []);
});

test('publishes only approved checksummed bytes and rolls back when a newer approval is returned', async t => {
  const directory = await newStore(t);
  const auth = 'Bearer ' + await enrollBimReviewer(directory, 'Isolated fixture', 'Unit-test identity');
  let version = 1;
  const service = createBimReview({ directory, loadIndex: async () => indexWithVersion(version), loadClip });
  const [v1] = (await service.queue()).entries;
  await assert.rejects(service.publishedMotion(v1.sha256), { status: 404 });
  await service.decide(request(v1, 'approve'), auth);
  assert.deepEqual(await service.publishedMotion(v1.sha256), clips.get(v1.sha256));
  version = 2;
  const [v2] = (await service.queue()).entries;
  assert.equal(v2.state, 'pending');
  assert.equal(v2.released.sha256, v1.sha256);
  const approvedV2 = await service.decide(request(v2, 'approve'), auth);
  assert.deepEqual((await service.published()).entries.map(entry => entry.sha256), [v2.sha256]);
  await service.decide(request(approvedV2, 'return', { note: 'Roll back while motion is corrected.' }), auth);
  assert.deepEqual((await service.published()).entries.map(entry => entry.sha256), [v1.sha256]);
  assert.deepEqual(await service.publishedMotion(v1.sha256), clips.get(v1.sha256));
  await assert.rejects(service.publishedMotion(v2.sha256), { status: 404 });
});

test('stages a self-contained pilot of approved versions only', async t => {
  const directory = await newStore(t);
  const auth = 'Bearer ' + await enrollBimReviewer(directory, 'Private fixture identity', 'Private fixture verification');
  const service = createBimReview({ directory, loadIndex: async () => indexWithVersion(1), loadClip });
  const output = path.join(directory, 'out');
  await assert.rejects(stageBimPilot(service, output), /needs at least one approved motion/);
  const [above] = (await service.queue()).entries;
  await service.decide(request(above, 'approve', { note: 'Private fixture note' }), auth);
  const pilot = await stageBimPilot(service, output);
  const html = await readFile(path.join(pilot, 'index.html'), 'utf8');
  const serialized = await readFile(path.join(pilot, 'release-index.json'), 'utf8');
  assert.match(html, /data-published-pilot/);
  assert.doesNotMatch(html, /bim-review\.html/);
  assert.doesNotMatch(serialized, /Private fixture/);
  assert.deepEqual(JSON.parse(serialized).entries.map(entry => entry.sha256), [above.sha256]);
  assert.deepEqual(await readFile(path.join(pilot, 'api', 'bim', 'published', above.sha256 + '.json')), clips.get(above.sha256));
  assert.deepEqual(JSON.parse(await readFile(path.join(pilot, 'lookup-data.json'), 'utf8')).catalog.map(sense => sense.term), ['above']);
});
