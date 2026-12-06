// The classroom keyword prototype maps these Malay forms to the same motion IDs.
const malayAliases = new Map([
  ['di atas', 'mysign-above'], ['di bawah', 'mysign-below'], ['satu', 'mysign-one'],
]);

export const bimTermKey = text => text.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
const key = bimTermKey;

export const bimOrigin = 'https://bim-motion-library.tanjunyong9960.workers.dev';

// The team handoff has no BIM user sign-off for these demo terms and motion versions.
export const bimReviews = [];

export const bimSenses = [
  ['en-above-location', 'above', 'en', 'In a higher position than something else.', 'The book is above the table.'],
  ['en-below-location', 'below', 'en', 'In a lower position than something else.', 'The bag is below the shelf.'],
  ['en-one-number', 'one', 'en', 'The number 1.', 'I have one book.'],
  ['ms-di-atas-location', 'di atas', 'ms', 'In a higher position than something else.', 'Buku itu di atas meja.'],
  ['ms-di-bawah-location', 'di bawah', 'ms', 'In a lower position than something else.', 'Beg itu di bawah rak.'],
  ['ms-satu-number', 'satu', 'ms', 'The number 1.', 'Saya ada satu buku.'],
  ['en-right-direction', 'right', 'en', 'Toward the right-hand side.', 'Turn right at the door.', null],
  ['en-right-correct', 'right', 'en', 'Correct or accurate.', 'That is the right answer.', null],
].map(([senseId, term, language, meaning, example, motionId]) => ({ senseId, term, language, meaning, example, motionId }));

export function senseVersion(sense) {
  return JSON.stringify([sense.senseId, sense.term, sense.language, sense.meaning, sense.example, sense.motionId === undefined ? '' : sense.motionId]);
}

export function sentenceTerms(text, catalog = bimSenses) {
  const words = [...text.matchAll(/[\p{L}\p{M}\p{N}]+(?:[-‐‑'’][\p{L}\p{M}\p{N}]+)*/gu)];
  const phrases = new Set(catalog.map(sense => key(sense.term)).filter(term => term.includes(' ')));
  const longest = Math.max(1, ...[...phrases].map(phrase => phrase.split(' ').length));
  const terms = [];
  for (let i = 0; i < words.length; i++) {
    const start = words[i].index;
    let last = i;
    let end = start + words[i][0].length;
    for (let count = 1; count < longest && i + count < words.length; count++) {
      const word = words[i + count];
      const candidateEnd = word.index + word[0].length;
      if (phrases.has(key(text.slice(start, candidateEnd)))) {
        last = i + count;
        end = candidateEnd;
      }
    }
    terms.push({ start, end, text: text.slice(start, end) });
    i = last;
  }
  return terms;
}

export function findBimEntry(index, term) {
  const alias = key(term);
  const mappedId = malayAliases.get(alias);
  return mappedId ? index.ids.get(mappedId) : index.aliases.get(alias);
}

export function findBimSenses(catalog, term, language) {
  const alias = key(term);
  return catalog.filter(sense => sense.term === alias && (!language || sense.language === language));
}

export function motionForSense(index, sense) {
  return sense.motionId === undefined ? findBimEntry(index, sense.term) : index.ids.get(sense.motionId);
}

export function resolveBimQuery({ index, catalog, term, language, senseId, released = [], decisions = [] }) {
  const candidates = findBimSenses(catalog, term, language);
  const sense = senseId ? candidates.find(item => item.senseId === senseId) : candidates.length === 1 ? candidates[0] : undefined;
  if (!sense) return { candidates, reason: candidates.length > 1 ? 'ambiguous' : 'missing-sense' };
  const version = senseVersion(sense);
  const release = released.find(entry => entry.senseId === sense.senseId && entry.senseVersion === version);
  const motion = release ?? motionForSense(index, sense);
  if (!release && motion && decisions.some(entry => entry.state === 'returned' && entry.senseId === sense.senseId
    && entry.senseVersion === version && entry.id === motion.id && entry.sha256 === motion.sha256)) {
    return { candidates, sense, reason: 'returned' };
  }
  return { candidates, sense, motion, release, reason: motion ? null : 'missing-motion' };
}

export function findBimDecision(records, term, entry) {
  const sense = bimSenses.find(sense => sense.term === key(term));
  if (!sense) return;
  const decision = records.find(record => record.state === 'approved' && record.senseId === sense.senseId && record.senseVersion === senseVersion(sense)
    && record.id === entry.id && record.sha256 === entry.sha256);
  return decision && { ...decision, meaning: sense.meaning };
}
