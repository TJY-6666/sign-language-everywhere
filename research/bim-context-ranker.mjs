const direction = 'en-right-direction';
const correct = 'en-right-correct';
const senses = [direction, correct];

function context(sentence, occurrence) {
  const words = sentence.toLowerCase().match(/[a-z]+(?:['’][a-z]+)*/g) ?? [];
  const positions = words.flatMap((word, position) => word === 'right' ? [position] : []);
  const focus = positions[occurrence];
  if (focus === undefined) return;
  const start = Math.max(0, focus - 3);
  const end = Math.min(words.length, focus + 4);
  const left = words.slice(start, focus).reverse();
  const right = words.slice(focus + 1, end);
  return { left, right };
}

export function rankByRules(sentence, occurrence = 0) {
  const words = context(sentence, occurrence);
  if (!words) return null;
  const { left, right } = words;
  const hasDirection = ['turn', 'bear', 'go', 'veer', 'head'].includes(left[0])
    || ['side', 'lane', 'fork', 'edge', 'turn', 'hand', 'arrow', 'exit', 'corner', 'of'].includes(right[0])
    || left[0] === 'the' && ['on', 'to'].includes(left[1]);
  const hasCorrectness = ['answer', 'choice', 'solution', 'decision', 'result', 'option', 'word', 'tool', 'person'].includes(right[0])
    || ['correct', 'exactly'].includes(left[0]) || ['is', 'was', 'were', 'feels', 'sounds'].includes(left[0]) && !right.length
    || left[0] === 'it' && ['got', 'get'].includes(left[1]);
  if (hasDirection === hasCorrectness) return null;
  return hasDirection ? direction : correct;
}

function features(sentence, occurrence) {
  const words = context(sentence, occurrence);
  if (!words) return [];
  const result = new Set();
  for (const [side, tokens] of Object.entries(words)) {
    tokens.forEach((token, position) => {
      result.add(`${side}:${token}`);
      if (position === 0) result.add(`${side}:near:${token}`);
    });
  }
  return [...result];
}

export function trainContextRanker(examples) {
  const vocabulary = new Set();
  const counts = new Map(senses.map(sense => [sense, { features: new Map(), appearances: 0, total: 0 }]));
  for (const { text, occurrence = 0, expected } of examples) {
    const row = counts.get(expected);
    if (!row) throw Error('Training examples need one of the existing BIM sense IDs.');
    const evidence = features(text, occurrence);
    if (!evidence.length) throw Error('Training examples must contain the selected occurrence of right with context.');
    row.appearances++;
    for (const feature of evidence) {
      vocabulary.add(feature);
      row.features.set(feature, (row.features.get(feature) ?? 0) + 1);
      row.total++;
    }
  }
  if ([...counts.values()].some(row => !row.appearances)) throw Error('Provide examples for both BIM senses.');
  return (sentence, occurrence = 0, minMargin = 1) => {
    const evidence = features(sentence, occurrence).filter(feature => vocabulary.has(feature));
    const ranking = senses.map(senseId => {
      const row = counts.get(senseId);
      let score = Math.log(row.appearances / examples.length);
      for (const feature of evidence) score += Math.log(((row.features.get(feature) ?? 0) + 1) / (row.total + vocabulary.size));
      return { senseId, score };
    }).sort((a, b) => b.score - a.score);
    const margin = ranking[0].score - ranking[1].score;
    return { ranking, evidence: evidence.length, margin, choice: evidence.length && margin >= minMargin ? ranking[0].senseId : null };
  };
}

export function scoreContextRanker(examples, predict) {
  const results = examples.map(example => ({ ...example, predicted: predict(example.text, example.occurrence ?? 0) }));
  const accepted = results.filter(row => row.predicted !== null);
  return {
    total: results.length,
    correct: results.filter(row => row.expected === row.predicted).length,
    accepted: accepted.length,
    correctAccepted: accepted.filter(row => row.expected === row.predicted).length,
    falseAccepts: accepted.filter(row => row.expected === null).length,
    results,
  };
}
