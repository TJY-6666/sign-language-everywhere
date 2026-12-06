import assert from 'node:assert/strict';
import test from 'node:test';
import { bimSenses, findBimDecision, findBimEntry, senseVersion, sentenceTerms } from '../public/bim-terms.js';
import { captionChoices } from '../public/bim-caption.js';

const entries = ['above', 'below', 'one'].map(alias => ({ id: `mysign-${alias}`, label: alias, sha256: alias }));
const index = {
  ids: new Map(entries.map(entry => [entry.id, entry])),
  aliases: new Map(entries.map(entry => [entry.label, entry])),
};

test('selects whole Malay phrases while preserving original spans, punctuation and repeats', () => {
  const text = '“Di\t Atas,” di bawah; di, bawah. Above above. sehari-hari';
  const terms = sentenceTerms(text);
  assert.deepEqual(terms.map(term => term.text), ['Di\t Atas', 'di bawah', 'di', 'bawah', 'Above', 'above', 'sehari-hari']);
  assert.ok(terms.every(({ start, end, text: term }) => text.slice(start, end) === term));
  assert.notEqual(terms[4].start, terms[5].start);
  assert.deepEqual(sentenceTerms('…!'), []);
});

test('maps only index aliases and project-backed Malay terms to cloud entries', () => {
  for (const [term, expected] of [['Above', 'above'], ['BELOW', 'below'], ['one', 'one'], ['Di  Atas', 'above'], ['di bawah', 'below'], ['satu', 'one']]) {
    assert.equal(findBimEntry(index, term)?.label, expected);
  }
  for (const term of ['atas', 'bawah', 'right', 'above-average']) assert.equal(findBimEntry(index, term), undefined);
  assert.equal(findBimEntry({ ...index, ids: new Map() }, 'di atas'), undefined);
});

test('BIM user review applies to the recorded term, motion ID and version', () => {
  const above = entries[0];
  const sense = bimSenses[0];
  const record = { senseId: sense.senseId, senseVersion: senseVersion(sense), id: above.id, sha256: above.sha256, state: 'approved' };
  assert.equal(findBimDecision([], 'above', above), undefined);
  assert.equal(findBimDecision([record], 'Above', above)?.state, 'approved');
  assert.equal(findBimDecision([record], 'di atas', above), undefined);
  assert.equal(findBimDecision([record], 'above', entries[1]), undefined);
  assert.equal(findBimDecision([record], 'above', { ...above, sha256: 'updated' }), undefined);
  assert.equal(findBimDecision([{ ...record, senseVersion: senseVersion({ ...sense, meaning: 'An older definition' }) }], 'above', above), undefined);
});

test('caption entries use the same phrases and keep ambiguous senses selectable', () => {
  const text = 'Pen itu di bawah buku. Turn right.';
  const choices = captionChoices(index, text);
  assert.equal(choices.find(choice => choice.text === 'di bawah')?.result.motion?.id, 'mysign-below');
  const right = choices.find(choice => choice.text === 'right').result;
  assert.equal(right.reason, 'ambiguous');
  assert.deepEqual(right.candidates.map(sense => sense.senseId), ['en-right-direction', 'en-right-correct']);
  assert.ok(choices.every(choice => text.slice(choice.start, choice.end) === choice.text));
  const release = { senseId: bimSenses[0].senseId, senseVersion: senseVersion(bimSenses[0]), id: 'mysign-above', sha256: 'older reviewed version' };
  assert.equal(captionChoices(index, 'Above', bimSenses, [release])[0].result.motion, release);
  assert.equal(captionChoices(index, 'di atas', bimSenses, [release])[0].result.release, undefined);
});
