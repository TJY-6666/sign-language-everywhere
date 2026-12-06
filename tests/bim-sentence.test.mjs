import assert from 'node:assert/strict';
import test from 'node:test';
import { makeBimSentence } from '../server/bim-sentence.mjs';

test('English and Malay meaning is mapped to the reference object, located object and relation, then stitched', async () => {
  const cases = [
    ['The book is above the table.', { figure: 'BOOK', ground: 'TABLE', relation: 'ABOVE' }, ['TABLE', 'BOOK', 'ABOVE'], ['table', 'book', 'above']],
    ['Pen itu di bawah buku.', { figure: 'PEN', ground: 'BOOK', relation: 'BELOW' }, ['BOOK', 'PEN', 'BELOW'], ['buku', 'pen', 'di bawah']],
  ];
  for (const [sentence, meaning, order, originalWords] of cases) {
    const result = await makeBimSentence(sentence, { infer: async text => { assert.equal(text, sentence); return { ...meaning, order }; } });
    assert.equal(result.status, 'ready');
    assert.deepEqual(result.order, order);
    assert.deepEqual(result.sourceTerms, originalWords.map(term => ({ term, occurrence: 0 })));
    assert.equal(result.clip.segments.length, order.length);
    assert.equal(result.clip.joins.length, order.length - 1);
    assert.deepEqual(result.sources.map(({ label }) => label.toUpperCase()), order);
  }
});

test('swapped meanings, missing signs and unsupported clauses do not play a misleading fragment', async () => {
  const original = 'The pen is below the book.';
  const result = await makeBimSentence(original, { infer: async () => ({ figure: 'BOOK', ground: 'PEN', relation: 'BELOW' }) });
  assert.deepEqual(result, { status: 'uncertain' });
  const meaning = { figure: 'PEN', ground: 'BOOK', relation: 'BELOW' };
  const wrongOrder = await makeBimSentence(original, { infer: async () => ({ ...meaning, order: ['PEN', 'BOOK', 'BELOW'] }) });
  assert.deepEqual(wrongOrder, { status: 'uncertain' });
  const missing = await makeBimSentence(original, {
    infer: async () => ({ ...meaning, order: ['BOOK', 'PEN', 'BELOW'] }), loadIndex: async () => new Map([['PEN', {}]]),
  });
  assert.deepEqual(missing, { status: 'missing-motion', order: ['BOOK', 'PEN', 'BELOW'], missing: ['BOOK', 'BELOW'] });
  for (const sentence of ['Above', 'The pen is not below the book.', 'The pen is below two books.', 'Is the pen below the book?']) {
    assert.deepEqual(await makeBimSentence(sentence, { infer: async () => assert.fail('unsupported input went to the model') }), { status: 'unsupported' });
  }
});

test('a merged caption can suggest one exact sentence without playing the rest of the caption', async () => {
  const infer = async () => assert.fail('a suggestion must wait for the reader to select it');
  const caption = 'maaf saya cakap hari ini saya akan cakap buku di atas meja helo di atas meja';
  const selection = await makeBimSentence(caption, { infer });
  assert.deepEqual(selection, { status: 'unsupported', example: 'buku di atas meja' });
  const confirmed = await makeBimSentence(selection.example, {
    infer: async () => ({ figure: 'BUKU', ground: 'MEJA', relation: 'di atas', order: ['MEJA', 'BOOK', 'ABOVE'] }),
  });
  assert.equal(confirmed.status, 'ready');
  assert.deepEqual(confirmed.order, ['TABLE', 'BOOK', 'ABOVE']);
  assert.equal(confirmed.clip.segments.length, 3);
  const automatic = await makeBimSentence(caption, { caption: true, infer: async text => {
    assert.equal(text, selection.example);
    return { figure: 'BOOK', ground: 'TABLE', relation: 'ABOVE', order: ['TABLE', 'BOOK', 'ABOVE'] };
  } });
  assert.equal(automatic.signedText, selection.example);
  assert.deepEqual(automatic.order, ['TABLE', 'BOOK', 'ABOVE']);
  assert.deepEqual(await makeBimSentence('Hello. The pen is below the book.', { infer }), {
    status: 'unsupported', example: 'The pen is below the book.',
  });
  for (const unclear of [
    'Saya akan cakap buku tidak di atas meja helo di atas meja',
    'I do not think the book is above the table.',
    'The pen is below the book. The pen is above the book.',
  ]) {
    assert.deepEqual(await makeBimSentence(unclear, { infer }), { status: 'unsupported' });
  }
  const correction = await makeBimSentence('The pen is below the book. That is false.', { caption: true, infer });
  assert.equal(correction.status, 'unsupported');
});

test('live captions sign a complete statement after a greeting while preserving the signed text', async () => {
  const figure = 'BOOK', ground = 'TABLE', relation = 'ABOVE', order = [ground, figure, relation];
  for (const [caption, sentence] of [
    ['so assalamualaikum ussalam buku di atas meja', 'buku di atas meja'],
    ['helo di atas saya buku di atas meja', 'buku di atas meja'],
    ['Hello. The book is above the table.', 'The book is above the table.'],
  ]) {
    const result = await makeBimSentence(caption, { caption: true, infer: async text => {
      assert.equal(text, sentence);
      return { figure, ground, relation, order };
    } });
    assert.equal(result.status, 'ready');
    assert.equal(result.signedText, sentence);
    assert.deepEqual(result.order, order);
    assert.equal(result.clip.segments.length, 3);
  }
  for (const caption of ['hello buku tidak di atas meja', 'hello kalau buku di atas meja',
    'hello buku di atas meja?', 'hello buku di atas meja itu tidak benar', 'di atas saya buku di atas meja']) {
    const result = await makeBimSentence(caption, { caption: true, infer: async () => assert.fail('unsupported caption reached the model') });
    assert.equal(result.status, 'unsupported');
  }
});

test('an explicit position-word lesson plays its quoted term only', async () => {
  const caption = 'the first preposition of place is atas atas above';
  const infer = async () => assert.fail('a quoted word should use direct motion lookup');
  const plan = await makeBimSentence(caption, { caption: true, infer });
  assert.equal(plan.status, 'ready');
  assert.equal(plan.signedText, 'above');
  assert.deepEqual(plan.order, ['ABOVE']);
  assert.equal(plan.clip.frames.length, 37);
  for (const text of ['the first preposition of place is atas below', 'the first preposition of place is not above', 'She is above the box']) {
    assert.equal((await makeBimSentence(text, { caption: true, infer })).status, 'unsupported');
  }
  assert.equal((await makeBimSentence(caption, { infer })).status, 'unsupported');
});
