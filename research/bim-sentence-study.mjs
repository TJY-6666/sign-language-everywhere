import { createHash, randomUUID } from 'node:crypto';
import { validateLandmarks } from '../extension/avatar/landmarks.js';
import { joinBimClips } from '../scripts/join-bim-clips.mjs';

export const meaningFields = ['agent', 'action', 'patient', 'recipient', 'place', 'time', 'polarity'];
const shaPattern = /^[a-f0-9]{64}$/;
const trialPattern = /^[a-f0-9-]{36}$/;
const filled = value => typeof value === 'string' && value.trim().length > 0;
const frameFields = ['pose', 'left', 'right', 'head', 'eyesClosed', 'browFurrow', 'lipPurse', 'mouthFrown',
  'mouthOpen', 'tongueOut', 'cheekPuff', 'leftTrackingWeight', 'rightTrackingWeight', 'imageFit', 'contact', 'cheekContact', 'approach'];

export async function prepareSentenceTrial(input, loadMotion) {
  const { source, meaning, units } = input ?? {};
  if (!source || !['signerId', 'fluencyEvidence', 'consentReference', 'recordingReference'].every(field => filled(source[field]))) {
    throw Error('Record the BIM signer, fluency evidence, consent and source recording.');
  }
  if (!meaning || !meaningFields.every(field => Object.hasOwn(meaning, field) && (meaning[field] === null || filled(meaning[field])))
    || !filled(meaning.action) || !['affirmative', 'negative'].includes(meaning.polarity)) {
    throw Error('Record the intended action, roles, place, time and polarity. Use null for unstated roles.');
  }
  if (!Array.isArray(units) || !units.length || units.some((unit, i) => !filled(unit?.label) || !filled(unit.motionFile)
    || !shaPattern.test(unit.sha256 ?? '') || !Number.isFinite(unit.sourceStartMs) || unit.sourceStartMs < 0
    || !Number.isFinite(unit.sourceEndMs) || unit.sourceEndMs <= unit.sourceStartMs
    || i > 0 && unit.sourceStartMs < units[i - 1].sourceEndMs)) {
    throw Error('Supply motion clips in the order and time ranges observed in the BIM recording.');
  }
  const clips = await Promise.all(units.map(async unit => {
    const bytes = await loadMotion(unit.motionFile);
    if (createHash('sha256').update(bytes).digest('hex') !== unit.sha256) throw Error('A trial motion does not match its recorded SHA-256.');
    return validateLandmarks(JSON.parse(bytes.toString('utf8')));
  }));
  const joined = clips.length === 1 ? clips[0] : joinBimClips(clips);
  const { format, fps, frames, armScale, joins = [] } = joined;
  const trialId = randomUUID();
  return {
    viewer: { version: 1, trialId, clip: { format, fps, armScale, frames: frames.map(frame => Object.fromEntries(
      frameFields.filter(field => Object.hasOwn(frame, field)).map(field => [field, frame[field]]),
    )) } },
    key: { version: 1, trialId, source, meaning, units, joins },
  };
}

export function evaluateRetelling(key, retelling, coding) {
  if (!trialPattern.test(key?.trialId ?? '') || key.trialId !== retelling?.trialId
    || !filled(retelling.observerId) || retelling.observerId.trim() === key.source.signerId.trim()
    || !filled(retelling.retelling) || !['en', 'ms', 'bim'].includes(retelling.language)) {
    throw Error('Enter a matching retelling from an observer other than the source signer.');
  }
  if (!filled(coding?.coderId) || !coding.judgments || !meaningFields.every(field =>
    ['matched', 'different', 'unclear', 'not-stated'].includes(coding.judgments[field])
    && (key.meaning[field] === null || coding.judgments[field] !== 'not-stated'))) {
    throw Error('Have a human assessor code each part of the retelling against the source meaning.');
  }
  return { trialId: key.trialId, observerId: retelling.observerId, coderId: coding.coderId,
    judgments: coding.judgments, understood: meaningFields.every(field =>
      coding.judgments[field] === (key.meaning[field] === null ? 'not-stated' : 'matched')) };
}
