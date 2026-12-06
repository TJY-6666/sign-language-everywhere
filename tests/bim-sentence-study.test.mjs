import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { evaluateRetelling, meaningFields, prepareSentenceTrial } from '../research/bim-sentence-study.mjs';

const frame = { pose: Array.from({ length: 6 }, () => [0, 0, 0]), left: null, right: null, sourceText: 'private source sentence' };
const bytes = Buffer.from(JSON.stringify({ format: 'landmarks-v1', fps: 20, frames: [frame, frame] }));
const sha256 = createHash('sha256').update(bytes).digest('hex');
const loadMotion = async () => bytes;
const source = { signerId: 'signer-1', fluencyEvidence: 'fixture', consentReference: 'private consent', recordingReference: 'private recording' };
const meaning = { agent: 'A', action: 'give', patient: 'book', recipient: 'B', place: null, time: 'yesterday', polarity: 'negative' };
const input = { source, meaning, units: [
  { label: 'Private source unit A', motionFile: 'motion-a.json', sha256, sourceStartMs: 100, sourceEndMs: 200 },
  { label: 'Private source unit B', motionFile: 'motion-b.json', sha256, sourceStartMs: 220, sourceEndMs: 330 },
] };

test('separates blinded playback from the signer and meaning and retains source order', async () => {
  const { viewer, key } = await prepareSentenceTrial(input, loadMotion);
  assert.deepEqual(key.units, input.units);
  assert.equal(key.joins[0].transitionFrames, 0);
  assert.equal(viewer.clip.frames.length, 4);
  assert.equal(viewer.trialId, key.trialId);
  assert.doesNotMatch(JSON.stringify(viewer), /private|negative|yesterday/i);
  await assert.rejects(prepareSentenceTrial({ ...input, source: null }, loadMotion), /BIM signer/);
  await assert.rejects(prepareSentenceTrial({ ...input, units: input.units.toReversed() }, loadMotion), /order and time/);
  await assert.rejects(prepareSentenceTrial(input, async () => Buffer.from('different bytes')), /SHA-256/);
});

test('requires a separate observer and all stated fields, including negation and direction of transfer', async () => {
  const { viewer, key } = await prepareSentenceTrial(input, loadMotion);
  const judgments = Object.fromEntries(meaningFields.map(field => [field, meaning[field] === null ? 'not-stated' : 'matched']));
  const retelling = { trialId: viewer.trialId, observerId: 'observer-1', language: 'en', retelling: 'A did not give B a book yesterday.' };
  assert.equal(evaluateRetelling(key, retelling, { coderId: 'coder-1', judgments }).understood, true);
  assert.equal(evaluateRetelling(key, retelling, { coderId: 'coder-1', judgments: { ...judgments, polarity: 'different' } }).understood, false);
  assert.throws(() => evaluateRetelling(key, { ...retelling, observerId: source.signerId }, { coderId: 'coder-1', judgments }), /other than the source/);
});
